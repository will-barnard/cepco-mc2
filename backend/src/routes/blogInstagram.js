'use strict';

/**
 * Instagram catch-up (migration 108) -- More -> Blog -> From Instagram,
 * admins only. Old Instagram posts become Workshop Blog drafts.
 *
 *   GET    /status                  imports, counts per filter, the draft
 *                                   queue and the dry-dock check, for polling
 *   POST   /uploads                 an export zip (or one part of one); read
 *                                   in the background (services/instagramImport.js)
 *   GET    /posts                   ?filter=&q=&sort=&page= one page of posts with
 *                                   their files, guesses and duplicate candidates
 *   PATCH  /posts/:id               edit the guesses before drafting (title,
 *                                   instrument, tags)
 *   POST   /posts/draft             { ids, combine } queue drafts (one per post,
 *                                   or one for all of them)
 *   POST   /posts/skip              { ids, reason, blog_post_id? } -- "already on
 *                                   the blog" (linked to that post) or "not needed"
 *   POST   /posts/restore           { ids } skipped / failed -> back on the list
 *   POST   /candidates/dismiss      { instagram_post_id, blog_post_id, dismissed }
 *                                   "not the same" (or undo)
 *   POST   /match                   re-score duplicates against the blog now,
 *                                   and start the photo check (fingerprint new
 *                                   photos, then re-score with "Same photo")
 *   GET    /judge, POST /judge      dry-dock's duplicate check: status / start
 *   GET    /files/:id               an export photo or video (Range-aware, so
 *                                   video plays on iPhones)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { query } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { asyncHandler, badRequest, notFound } = require('../middleware/errors');
const storage = require('../storage');
const blog = require('../services/blog');
const importer = require('../services/instagramImport');
const match = require('../services/instagramMatch');
const judge = require('../services/instagramJudge');
const photoMatch = require('../services/photoMatch');
const drafts = require('../services/instagramDrafts');

const router = express.Router();
router.use(requireAuth, requireAdmin);

const TMP_DIR = process.env.UPLOAD_TMP_DIR || path.join(os.tmpdir(), 'mc2-uploads');
fs.mkdirSync(TMP_DIR, { recursive: true });

const upload = multer({
  storage: multer.diskStorage({
    destination: TMP_DIR,
    filename: (req, file, cb) => cb(null, `instagram-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.zip`),
  }),
  limits: { fileSize: 8 * 1024 * 1024 * 1024, files: 1 },
});

const PAGE_SIZE = 40;

// "Flagged": a blog post may already cover it, and no one (person or
// dry-dock) has ruled that out.
const FLAGGED = `EXISTS (SELECT 1 FROM instagram_duplicate_candidates c
                  WHERE c.instagram_post_id = p.id AND NOT c.dismissed
                    AND c.verdict IS DISTINCT FROM 'different')`;
const FILTERS = {
  ready: `p.status = 'new' AND p.image_count > 0 AND NOT ${FLAGGED}`,
  duplicates: `p.status = 'new' AND ${FLAGGED}`,
  video_only: `p.status = 'new' AND p.image_count = 0 AND NOT ${FLAGGED}`,
  working: "p.status IN ('queued', 'working')",
  problems: "p.status = 'error'",
  drafted: "p.status = 'drafted'",
  skipped: "p.status = 'skipped'",
  all: 'TRUE',
};

function idList(v) {
  if (!Array.isArray(v) || !v.length) throw badRequest('Pick some posts first');
  const ids = [...new Set(v.map(Number))];
  if (ids.some((n) => !Number.isInteger(n))) throw badRequest('Bad post id');
  if (ids.length > 500) throw badRequest('500 at a time at most');
  return ids;
}

async function assertInstrument(id) {
  if (id === null || id === undefined || id === '') return null;
  const n = Number(id);
  if (!Number.isInteger(n)) throw badRequest('Bad instrument');
  const { rows } = await query('SELECT id FROM instruments WHERE id = $1', [n]);
  if (!rows[0]) throw badRequest('That instrument no longer exists');
  return n;
}

const instrumentLabel = (r) => (r ? [r.year, r.model].filter(Boolean).join(' ') + (r.nickname ? ` “${r.nickname}”` : '') : null);

// ---------------------------------------------------------------------------
// Status / uploads
// ---------------------------------------------------------------------------

router.get('/status', asyncHandler(async (req, res) => {
  const counts = {};
  const { rows: [c] } = await query(
    `SELECT ${Object.entries(FILTERS).map(([k, w]) => `count(*) FILTER (WHERE ${w})::int AS ${k}`).join(', ')}
       FROM instagram_posts p`,
  );
  Object.assign(counts, c);
  const { rows: imports } = await query(
    `SELECT i.*, e.name AS created_by_name FROM instagram_imports i
       LEFT JOIN employees e ON e.id = i.created_by ORDER BY i.id DESC LIMIT 10`,
  );
  const { rows: [files] } = await query('SELECT count(*)::int AS count FROM instagram_files');
  res.json({
    counts, imports, files_stored: files.count, judge: await judge.status(), photos: await photoMatch.status(),
  });
}));

router.post('/uploads', upload.single('export'), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('No file');
  if (!/\.zip$/i.test(req.file.originalname || '')) {
    fs.promises.unlink(req.file.path).catch(() => {});
    throw badRequest('That isn’t a zip — upload the file Instagram sent, as it came');
  }
  const { rows: [imp] } = await query(
    'INSERT INTO instagram_imports (file_name, created_by) VALUES ($1, $2) RETURNING *',
    [req.file.originalname, req.user.id],
  );
  // Not awaited: the page polls /status.
  importer.processUpload(imp.id, req.file.path);
  res.status(202).json(imp);
}));

// ---------------------------------------------------------------------------
// Posts
// ---------------------------------------------------------------------------

router.get('/posts', asyncHandler(async (req, res) => {
  const filter = FILTERS[req.query.filter] ? req.query.filter : 'ready';
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const params = [];
  const where = [FILTERS[filter]];
  const q = String(req.query.q || '').trim();
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
    where.push(`(p.caption ILIKE $${params.length} OR p.suggested_title ILIKE $${params.length})`);
  }
  const order = req.query.sort === 'oldest' ? 'p.posted_at ASC, p.id' : 'p.posted_at DESC, p.id DESC';
  const { rows: [{ total }] } = await query(`SELECT count(*)::int AS total FROM instagram_posts p WHERE ${where.join(' AND ')}`, params);
  params.push(PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const { rows } = await query(
    `SELECT p.id, p.kind, p.caption, p.posted_at, p.media, p.image_count, p.video_count, p.status, p.status_error,
            p.skip_reason, p.blog_post_id, p.suggested_title, p.suggested_tags, p.suggested_instrument_id,
            si.year AS si_year, si.model AS si_model, si.nickname AS si_nickname,
            p.photo_instrument, pi.year AS pi_year, pi.model AS pi_model, pi.nickname AS pi_nickname,
            bp.title AS blog_post_title, (bp.shopify_article_id IS NULL) AS blog_post_is_draft
       FROM instagram_posts p
       LEFT JOIN instruments si ON si.id = p.suggested_instrument_id
       LEFT JOIN instruments pi ON pi.id = (p.photo_instrument->>'instrument_id')::int
       LEFT JOIN blog_posts bp ON bp.id = p.blog_post_id
      WHERE ${where.join(' AND ')}
      ORDER BY ${order}
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );

  const ids = rows.map((r) => r.id);
  const uris = rows.flatMap((r) => (r.media || []).map((m) => m.uri));
  const [{ rows: files }, { rows: cands }] = await Promise.all([
    uris.length ? query('SELECT id, uri FROM instagram_files WHERE uri = ANY($1)', [uris]) : { rows: [] },
    ids.length ? query(
      `SELECT c.*, b.title, b.handle, b.published_at, b.dated_as_of, (b.shopify_article_id IS NULL) AS is_draft,
              b.featured_image_url, b.managed
         FROM instagram_duplicate_candidates c JOIN blog_posts b ON b.id = c.blog_post_id
        WHERE c.instagram_post_id = ANY($1)
        ORDER BY (c.verdict = 'same') DESC NULLS LAST, cardinality(c.anchors) DESC, c.score DESC`,
      [ids],
    ) : { rows: [] },
  ]);
  const fileId = new Map(files.map((f) => [f.uri, f.id]));
  const byPost = {};
  for (const c of cands) (byPost[c.instagram_post_id] ||= []).push(c);

  res.json({
    filter,
    page,
    page_size: PAGE_SIZE,
    total,
    posts: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      caption: r.caption,
      posted_at: r.posted_at,
      image_count: r.image_count,
      video_count: r.video_count,
      status: r.status,
      status_error: r.status_error,
      skip_reason: r.skip_reason,
      blog_post: r.blog_post_id ? { id: r.blog_post_id, title: r.blog_post_title, is_draft: r.blog_post_is_draft } : null,
      suggested_title: r.suggested_title,
      suggested_tags: r.suggested_tags,
      suggested_instrument: r.suggested_instrument_id
        ? { id: r.suggested_instrument_id, label: instrumentLabel({ year: r.si_year, model: r.si_model, nickname: r.si_nickname }) }
        : null,
      // One of this post's photos is one of a piece's inventory photos (migration 110).
      photo_instrument: r.photo_instrument
        ? {
          id: r.photo_instrument.instrument_id,
          label: instrumentLabel({ year: r.pi_year, model: r.pi_model, nickname: r.pi_nickname }) || `Instrument #${r.photo_instrument.instrument_id}`,
          dismissed: !!r.photo_instrument.dismissed,
          ig_url: `/api/blog/instagram/files/${r.photo_instrument.file_id}`,
          inventory_url: `/api/inventory/photos/${r.photo_instrument.photo_id}/view`,
        }
        : null,
      media: (r.media || []).map((m) => ({
        kind: m.kind,
        uri: m.uri,
        url: fileId.has(m.uri) ? `/api/blog/instagram/files/${fileId.get(m.uri)}` : null,
      })),
      missing_files: (r.media || []).filter((m) => !fileId.has(m.uri)).length,
      candidates: (byPost[r.id] || []).map((c) => ({
        blog_post_id: c.blog_post_id,
        title: c.title,
        date: c.published_at || c.dated_as_of,
        is_draft: c.is_draft,
        from_old_site: !c.managed,
        thumb: c.featured_image_url,
        score: c.score,
        // "Likely" needs something identifying on both sides (or dry-dock's
        // checked "same"); similar wording alone is only ever "maybe".
        likely: c.verdict === 'same' || (c.anchors.length > 0 && c.score >= match.LIKELY),
        reasons: c.reasons,
        anchors: c.anchors,
        conflicts: c.conflicts,
        evidence: c.evidence,
        // The same photo on both sides, to show next to each other.
        photo_pairs: (c.photo_pairs || []).map((x) => ({
          ig_url: `/api/blog/instagram/files/${x.file_id}`, blog_url: x.url, score: x.score,
        })),
        verdict: c.verdict,
        verdict_reason: c.verdict_reason,
        verdict_worker: c.verdict_worker,
        dismissed: c.dismissed,
      })),
    })),
  });
}));

router.patch('/posts/:id(\\d+)', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const { rows: [p] } = await query('SELECT * FROM instagram_posts WHERE id = $1', [req.params.id]);
  if (!p) throw notFound('Post not found');
  if (!['new', 'error', 'skipped'].includes(p.status)) throw badRequest('This one is already drafted (or on its way) — edit the draft instead');
  const next = { ...p };
  if (b.suggested_title !== undefined) next.suggested_title = String(b.suggested_title || '').trim().slice(0, 255) || null;
  if (b.suggested_tags !== undefined) next.suggested_tags = blog.cleanTags(b.suggested_tags);
  if (b.suggested_instrument_id !== undefined) next.suggested_instrument_id = await assertInstrument(b.suggested_instrument_id);
  // "Not this instrument" on the one a photo pointed to: the photo check
  // mustn't put it back next run. Choosing it again undoes that.
  let photoInst = p.photo_instrument;
  if (photoInst && b.suggested_instrument_id !== undefined) {
    if (next.suggested_instrument_id === null && p.suggested_instrument_id === photoInst.instrument_id) photoInst = { ...photoInst, dismissed: true };
    if (next.suggested_instrument_id === photoInst.instrument_id) photoInst = { ...photoInst, dismissed: false };
  }
  await query(
    `UPDATE instagram_posts SET suggested_title = $2, suggested_tags = $3, suggested_instrument_id = $4,
            photo_instrument = $5, updated_at = now()
      WHERE id = $1`,
    [p.id, next.suggested_title, next.suggested_tags, next.suggested_instrument_id,
      photoInst ? JSON.stringify(photoInst) : null],
  );
  res.json({ ok: true });
}));

router.post('/posts/draft', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const ids = idList(b.ids);
  const combine = b.combine === true && ids.length > 1;
  const { rows } = await query('SELECT id, status FROM instagram_posts WHERE id = ANY($1)', [ids]);
  if (rows.length !== ids.length) throw badRequest('Some of those posts no longer exist — reload');
  if (rows.some((r) => !['new', 'error'].includes(r.status))) throw badRequest('Some of those are already drafted, queued or skipped — reload');

  let options = null;
  if (combine) {
    options = {};
    if (b.title !== undefined) options.title = String(b.title || '').trim().slice(0, 255) || undefined;
    if (b.instrument_id !== undefined) options.instrument_id = await assertInstrument(b.instrument_id);
  }
  const group = combine ? crypto.randomUUID() : null;
  await query(
    `UPDATE instagram_posts SET status = 'queued', status_error = NULL, draft_group = $2, draft_options = $3,
            queued_at = now(), queued_by = $4, updated_at = now()
      WHERE id = ANY($1)`,
    [ids, group, options ? JSON.stringify(options) : null, req.user.id],
  );
  drafts.kick();
  res.json({ queued: ids.length, drafts: combine ? 1 : ids.length });
}));

router.post('/posts/skip', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const ids = idList(b.ids);
  const reason = b.reason === 'already_blogged' ? 'already_blogged' : 'not_needed';
  let blogPostId = null;
  if (reason === 'already_blogged') {
    blogPostId = Number(b.blog_post_id);
    const { rows: [bp] } = await query('SELECT id, instrument_id FROM blog_posts WHERE id = $1', [blogPostId]);
    if (!bp) throw badRequest('Which blog post covers it?');
    // The Instagram post knew the instrument and the blog post didn't: link
    // it (MC2-only, nothing changes on the site).
    if (!bp.instrument_id) {
      await query(
        `UPDATE blog_posts SET instrument_id = (SELECT suggested_instrument_id FROM instagram_posts
                                                 WHERE id = ANY($2) AND suggested_instrument_id IS NOT NULL LIMIT 1)
          WHERE id = $1 AND instrument_id IS NULL`,
        [bp.id, ids],
      );
    }
  }
  const { rowCount } = await query(
    `UPDATE instagram_posts SET status = 'skipped', skip_reason = $2, blog_post_id = $3, status_error = NULL, updated_at = now()
      WHERE id = ANY($1) AND status IN ('new', 'error')`,
    [ids, reason, blogPostId],
  );
  res.json({ skipped: rowCount });
}));

router.post('/posts/restore', asyncHandler(async (req, res) => {
  const ids = idList((req.body || {}).ids);
  const { rowCount } = await query(
    `UPDATE instagram_posts SET status = 'new', skip_reason = NULL, blog_post_id = NULL, status_error = NULL,
            draft_group = NULL, draft_options = NULL, updated_at = now()
      WHERE id = ANY($1) AND status IN ('skipped', 'error')`,
    [ids],
  );
  res.json({ restored: rowCount });
}));

// ---------------------------------------------------------------------------
// Duplicates
// ---------------------------------------------------------------------------

router.post('/candidates/dismiss', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const { rowCount } = await query(
    'UPDATE instagram_duplicate_candidates SET dismissed = $3 WHERE instagram_post_id = $1 AND blog_post_id = $2',
    [Number(b.instagram_post_id), Number(b.blog_post_id), b.dismissed !== false],
  );
  if (!rowCount) throw notFound('That match is gone — reload');
  res.json({ ok: true });
}));

router.post('/match', asyncHandler(async (req, res) => {
  const out = await match.refreshDuplicates();
  photoMatch.start();
  res.json({ ...out, photos: await photoMatch.status() });
}));

router.get('/judge', asyncHandler(async (req, res) => {
  res.json(await judge.status());
}));

router.post('/judge', asyncHandler(async (req, res) => {
  res.json(await judge.start());
}));

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

router.get('/files/:id(\\d+)', asyncHandler(async (req, res) => {
  const { rows: [f] } = await query('SELECT * FROM instagram_files WHERE id = $1', [req.params.id]);
  if (!f) throw notFound('File not found');
  if (f.driver !== storage.name) throw badRequest('That file is stored somewhere this server can’t read');
  const buf = await storage.readObject(f.storage_key);
  res.set('Content-Type', f.content_type || 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=86400');
  res.set('Accept-Ranges', 'bytes');
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : buf.length - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : buf.length - 1;
    start = Math.max(0, start);
    end = Math.min(end, buf.length - 1);
    if (start > end) { res.status(416).set('Content-Range', `bytes */${buf.length}`).end(); return; }
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${buf.length}`);
    res.end(buf.subarray(start, end + 1));
    return;
  }
  res.end(buf);
}));

router.use((err, req, res, next) => {
  if (err && err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'That zip is over 8 GB — ask Instagram for a smaller date range' });
  if (err && err.configError) return res.status(503).json({ error: 'Shopify isn’t connected on this server (SHOPIFY_* settings)' });
  return next(err);
});

module.exports = router;
