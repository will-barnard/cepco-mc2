'use strict';

/**
 * Blog (migration 106) -- More -> Blog, admins only. See services/blog.js
 * for how MC2 and Shopify split the work.
 *
 *   GET    /posts                   every post (synced from Shopify if stale)
 *   POST   /sync                    pull from Shopify now
 *   GET    /tags                    the blog's tags, with how many posts use each
 *   GET    /needs-copy-count        for the dashboard reminder
 *   GET    /posts/:id               one post, its photos, its instrument
 *   POST   /uploads                 one dropped photo -> Shopify Files
 *   POST   /uploads/from-mc2        an MC2 instrument/ticket photo -> Shopify Files
 *   POST   /posts                   new post (photos already uploaded)
 *   PATCH  /posts/:id               edit; a migrated post only title/tags/
 *                                   visibility/instrument
 *   DELETE /posts/:id               delete a post made in MC2
 *   GET    /instruments/:id/photos  an instrument's photos + suggested tags
 *
 * Photos go up one at a time as they're dropped in (each its own request,
 * so a dozen phone photos never ride one long request, and the form shows
 * each one's progress); the post is then saved with the list of uploaded
 * files.
 */

const express = require('express');
const multer = require('multer');
const { query, withTransaction } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { asyncHandler, badRequest, notFound } = require('../middleware/errors');
const storage = require('../storage');
const config = require('../config');
const blog = require('../services/blog');

const router = express.Router();
router.use(requireAuth, requireAdmin);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

const SOURCE_KINDS = new Set(['upload', 'instrument_photo', 'ticket_photo']);

const text = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};

async function loadPost(id) {
  const { rows: [post] } = await query('SELECT * FROM blog_posts WHERE id = $1', [id]);
  if (!post) throw notFound('Post not found');
  return post;
}

async function postDetail(id) {
  const post = await loadPost(id);
  const photos = await blog.loadPhotos(post.id);
  let instrument = null;
  if (post.instrument_id) {
    const { rows } = await query(
      'SELECT id, nickname, model, year, family, ownership FROM instruments WHERE id = $1', [post.instrument_id],
    );
    instrument = rows[0] || null;
  }
  // Shopify admin's editor for the post (the old site's posts are edited there).
  const numeric = post.shopify_article_id ? post.shopify_article_id.split('/').pop() : null;
  const adminUrl = numeric && config.shopify.shopDomain ? `https://${config.shopify.shopDomain}/admin/articles/${numeric}` : null;
  return { ...post, photos, instrument, url: await blog.storefrontUrl(post.handle), admin_url: adminUrl };
}

async function assertInstrument(id) {
  if (id === null || id === undefined || id === '') return null;
  const n = Number(id);
  if (!Number.isInteger(n)) throw badRequest('Bad instrument');
  const { rows } = await query('SELECT id FROM instruments WHERE id = $1', [n]);
  if (!rows[0]) throw badRequest('That instrument no longer exists');
  return n;
}

/** The photo list a managed post is saved with, in order. */
function cleanPhotos(list, title) {
  if (!Array.isArray(list)) throw badRequest('photos must be a list');
  if (list.length > 150) throw badRequest('That’s a lot of photos — 150 at most per post');
  return list.map((p, i) => {
    const url = text(p && p.url, 2000);
    if (!url || !/^https:\/\/cdn\.shopify\.com\//.test(url)) throw badRequest('A photo hasn’t finished uploading');
    const kind = SOURCE_KINDS.has(p.source_kind) ? p.source_kind : 'upload';
    return {
      shopify_file_id: text(p.shopify_file_id, 200),
      url,
      alt: text(p.alt, 300) || `${title} – photo ${i + 1}`,
      sort_order: i,
      is_featured: !!p.is_featured,
      source_kind: kind,
      source_id: kind === 'upload' ? null : (Number.isInteger(Number(p.source_id)) ? Number(p.source_id) : null),
    };
  }).map((p, i, all) => (all.some((x) => x.is_featured) ? p : { ...p, is_featured: i === 0 }));
}

async function savePhotos(client, postId, photos) {
  await client.query('DELETE FROM blog_post_photos WHERE post_id = $1', [postId]);
  for (const p of photos) {
    // eslint-disable-next-line no-await-in-loop
    await client.query(
      `INSERT INTO blog_post_photos (post_id, shopify_file_id, url, alt, sort_order, is_featured, source_kind, source_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [postId, p.shopify_file_id, p.url, p.alt, p.sort_order, p.is_featured, p.source_kind, p.source_id],
    );
  }
}

// ---------------------------------------------------------------------------
// List / sync / tags
// ---------------------------------------------------------------------------

router.get('/posts', asyncHandler(async (req, res) => {
  // A Shopify hiccup shouldn't hide the posts MC2 already has.
  let syncError = null;
  try { await blog.syncIfStale(); } catch (err) { syncError = err.message; }
  const { rows } = await query(
    `SELECT p.id, p.title, p.handle, p.tags, p.author_name, p.is_published, p.published_at,
            p.featured_image_url, p.managed, p.needs_copy, p.instrument_id, p.updated_at,
            i.nickname AS instrument_nickname, i.model AS instrument_model, i.year AS instrument_year,
            (SELECT count(*)::int FROM blog_post_photos ph WHERE ph.post_id = p.id) AS photo_count
       FROM blog_posts p LEFT JOIN instruments i ON i.id = p.instrument_id
      ORDER BY p.is_published, p.published_at DESC NULLS FIRST, p.id DESC`,
  );
  const state = await blog.syncState();
  res.json({
    posts: rows,
    synced_at: state.synced_at,
    sync_error: syncError,
    blog_title: state.blog_title,
    blog_url: state.blog_handle ? `https://chicagoelectricpiano.com/blogs/${state.blog_handle}` : null,
  });
}));

router.post('/sync', asyncHandler(async (req, res) => {
  await blog.sync();
  res.json({ ok: true, synced_at: (await blog.syncState()).synced_at });
}));

router.get('/tags', asyncHandler(async (req, res) => {
  const state = await blog.syncState();
  const { rows } = await query(
    'SELECT t AS tag, count(*)::int AS count FROM blog_posts, unnest(tags) t GROUP BY t',
  );
  const counts = new Map(rows.map((r) => [r.tag, r.count]));
  const all = new Set([...(state.tags || []), ...counts.keys()]);
  res.json([...all]
    .map((tag) => ({ tag, count: counts.get(tag) || 0 }))
    .sort((a, b) => a.tag.localeCompare(b.tag, undefined, { sensitivity: 'base' })));
}));

router.get('/needs-copy-count', asyncHandler(async (req, res) => {
  const { rows: [r] } = await query('SELECT count(*)::int AS count FROM blog_posts WHERE needs_copy');
  res.json(r);
}));

router.get('/posts/:id(\\d+)', asyncHandler(async (req, res) => {
  res.json(await postDetail(req.params.id));
}));

// ---------------------------------------------------------------------------
// Photos
// ---------------------------------------------------------------------------

router.post('/uploads', upload.single('photo'), asyncHandler(async (req, res) => {
  if (!req.file) throw badRequest('No photo');
  if (!/^image\//.test(req.file.mimetype || '')) throw badRequest('Photos only');
  res.json({
    ...(await blog.uploadImage({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      mimeType: req.file.mimetype,
      alt: text(req.body.alt, 300),
    })),
    source_kind: 'upload',
    source_id: null,
  });
}));

// A photo already in MC2 (an instrument photo set, or a ticket photo).
router.post('/uploads/from-mc2', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const id = Number(b.id);
  if (!Number.isInteger(id)) throw badRequest('Which photo?');
  let row;
  if (b.kind === 'instrument_photo') {
    ({ rows: [row] } = await query('SELECT storage_key, driver, file_name, content_type FROM instrument_photos WHERE id = $1', [id]));
  } else if (b.kind === 'ticket_photo') {
    ({ rows: [row] } = await query('SELECT storage_key, driver, file_name, content_type FROM ticket_attachments WHERE id = $1', [id]));
  } else {
    throw badRequest('Unknown photo kind');
  }
  if (!row) throw notFound('Photo not found');
  if (row.driver !== storage.name) throw badRequest('That photo is stored somewhere this server can’t read');
  if (row.content_type && !/^image\/(jpe?g|png|gif|webp)$/i.test(row.content_type)) {
    throw badRequest('That photo isn’t a JPEG/PNG — re-upload it from your computer instead');
  }
  const buffer = await storage.readObject(row.storage_key);
  res.json({
    ...(await blog.uploadImage({
      buffer, filename: row.file_name, mimeType: row.content_type, alt: text(b.alt, 300),
    })),
    source_kind: b.kind,
    source_id: id,
  });
}));

router.get('/instruments/:id(\\d+)/photos', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  const { rows: [instrument] } = await query(
    'SELECT id, nickname, model, year, family, ownership, sale_status FROM instruments WHERE id = $1', [id],
  );
  if (!instrument) throw notFound('Instrument not found');
  const [sets, photos, ticketPhotos] = await Promise.all([
    query('SELECT id, name, taken_on FROM instrument_photo_sets WHERE instrument_id = $1 ORDER BY taken_on DESC, id DESC', [id]),
    query('SELECT id, set_id, caption, content_type FROM instrument_photos WHERE instrument_id = $1 ORDER BY sort_order, uploaded_at', [id]),
    query(
      `SELECT a.id, a.ticket_id, a.caption, a.content_type, t.title AS ticket_title
         FROM ticket_attachments a JOIN tickets t ON t.id = a.ticket_id
        WHERE t.instrument_id = $1
          AND (a.content_type ILIKE 'image/%'
               OR (a.content_type IS NULL AND a.file_name ~* '\\.(jpe?g|png|gif|webp)$'))
        ORDER BY a.uploaded_at DESC`,
      [id],
    ),
  ]);
  const bySet = {};
  for (const p of photos.rows) (bySet[p.set_id] ||= []).push({ ...p, view_url: `/api/inventory/photos/${p.id}/view` });
  res.json({
    instrument,
    photo_sets: sets.rows.map((s) => ({ ...s, photos: bySet[s.id] || [] })).filter((s) => s.photos.length),
    ticket_photos: ticketPhotos.rows.map((p) => ({ ...p, view_url: `/api/attachments/${p.id}/view` })),
    suggested_tags: await blog.suggestTagsForInstrument(id),
  });
}));

// ---------------------------------------------------------------------------
// Create / edit / delete
// ---------------------------------------------------------------------------

router.post('/posts', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const title = text(b.title, 255);
  if (!title) throw badRequest('Give the post a title');
  const photos = cleanPhotos(b.photos || [], title);
  const bodyText = text(b.body_text, 50000);
  if (!photos.length && !bodyText) throw badRequest('Add some photos (or some copy)');
  const post = {
    title,
    tags: blog.cleanTags(b.tags),
    author_name: text(b.author_name, 120) || req.user.name,
    is_published: b.is_published !== false,
    managed: true,
    body_text: bodyText,
    video_url: text(b.video_url, 500),
    closing_line: text(b.closing_line, 500),
    summary: text(b.summary, 1000),
    // Photos-only posts are the "dump now, write later" case.
    needs_copy: typeof b.needs_copy === 'boolean' ? b.needs_copy : !bodyText,
    instrument_id: await assertInstrument(b.instrument_id ?? null),
  };
  if (post.video_url && !blog.youtubeId(post.video_url)) throw badRequest('That doesn’t look like a YouTube link');

  const article = await blog.pushToShopify(post, photos);
  const cols = { ...post, ...blog.articleColumns(article) };
  const id = await withTransaction(async (client) => {
    const { rows: [row] } = await client.query(
      `INSERT INTO blog_posts (shopify_article_id, title, handle, tags, author_name, is_published, published_at,
                               featured_image_url, managed, body_text, video_url, closing_line, summary,
                               needs_copy, instrument_id, created_by, shopify_updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [cols.shopify_article_id, cols.title, cols.handle, cols.tags, cols.author_name, cols.is_published,
        cols.published_at, cols.featured_image_url, cols.body_text, cols.video_url, cols.closing_line,
        cols.summary, cols.needs_copy, cols.instrument_id, req.user.id, cols.shopify_updated_at],
    );
    await savePhotos(client, row.id, photos);
    return row.id;
  });
  res.status(201).json(await postDetail(id));
}));

router.patch('/posts/:id(\\d+)', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const old = await loadPost(req.params.id);
  const next = { ...old };

  if (b.title !== undefined) {
    next.title = text(b.title, 255);
    if (!next.title) throw badRequest('A post needs a title');
  }
  if (b.tags !== undefined) next.tags = blog.cleanTags(b.tags);
  if (b.is_published !== undefined) next.is_published = !!b.is_published;
  if (b.instrument_id !== undefined) next.instrument_id = await assertInstrument(b.instrument_id);

  let photos = null;
  if (old.managed) {
    if (b.author_name !== undefined) next.author_name = text(b.author_name, 120);
    if (b.body_text !== undefined) next.body_text = text(b.body_text, 50000);
    if (b.video_url !== undefined) {
      next.video_url = text(b.video_url, 500);
      if (next.video_url && !blog.youtubeId(next.video_url)) throw badRequest('That doesn’t look like a YouTube link');
    }
    if (b.closing_line !== undefined) next.closing_line = text(b.closing_line, 500);
    if (b.summary !== undefined) next.summary = text(b.summary, 1000);
    if (b.needs_copy !== undefined) next.needs_copy = !!b.needs_copy;
    photos = b.photos !== undefined ? cleanPhotos(b.photos, next.title) : await blog.loadPhotos(old.id);
  } else {
    const off = ['body_text', 'video_url', 'closing_line', 'summary', 'photos', 'author_name']
      .filter((k) => b[k] !== undefined);
    if (off.length) throw badRequest('This post came from the old site — edit its text and photos in Shopify admin');
    if (b.needs_copy !== undefined) next.needs_copy = !!b.needs_copy;
  }

  // Shopify only needs to hear about what it shows.
  const shopifyChanged = ['title', 'is_published', 'body_text', 'video_url', 'closing_line', 'summary', 'author_name']
    .some((k) => next[k] !== old[k])
    || JSON.stringify(next.tags) !== JSON.stringify(old.tags)
    || (old.managed && b.photos !== undefined);
  if (shopifyChanged && old.shopify_article_id) {
    Object.assign(next, blog.articleColumns(await blog.pushToShopify(next, photos || [])));
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE blog_posts SET title = $2, handle = $3, tags = $4, author_name = $5, is_published = $6,
              published_at = $7, featured_image_url = $8, body_text = $9, video_url = $10, closing_line = $11,
              summary = $12, needs_copy = $13, instrument_id = $14, shopify_updated_at = $15, updated_at = now()
        WHERE id = $1`,
      [old.id, next.title, next.handle, next.tags, next.author_name, next.is_published, next.published_at,
        next.featured_image_url, next.body_text, next.video_url, next.closing_line, next.summary,
        next.needs_copy, next.instrument_id, next.shopify_updated_at],
    );
    if (old.managed && b.photos !== undefined) await savePhotos(client, old.id, photos);
  });
  res.json(await postDetail(old.id));
}));

router.delete('/posts/:id(\\d+)', asyncHandler(async (req, res) => {
  const post = await loadPost(req.params.id);
  if (!post.managed) throw badRequest('Posts from the old site can only be deleted in Shopify admin');
  if (post.shopify_article_id) await blog.deleteArticle(post.shopify_article_id);
  await query('DELETE FROM blog_posts WHERE id = $1', [post.id]);
  res.status(204).end();
}));

// Not configured: every call says so plainly instead of a raw Shopify error.
router.use((err, req, res, next) => {
  if (err && err.configError) {
    return res.status(503).json({ error: 'Shopify isn’t connected on this server (SHOPIFY_* settings)' });
  }
  return next(err);
});

module.exports = router;

