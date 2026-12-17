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
 *   POST   /posts                   new post (photos already uploaded);
 *                                   { draft: true } keeps it in MC2 only
 *   PATCH  /posts/:id               edit; a migrated post only title/tags/
 *                                   visibility/instrument; { publish: true }
 *                                   puts a draft on the site
 *
 * Drafts: a post made in MC2 with no Shopify article yet. Saving one never
 * touches Shopify (its photos are already in Shopify Files, but nothing
 * shows anywhere), so a half-done post can sit for as long as it needs.
 * Publishing creates the article. Once published, a post can be hidden
 * from the site (is_published false) but doesn't go back to being a draft.
 *
 * Past-dating: { publish_date } (a past time) on Publish, or on a post that's
 * already on the site, sets the date the blog shows and sorts it by.
 *
 * Scheduling (migration 107): a draft with { scheduled_for } is published by
 * services/blogScheduler.js at that time; { scheduled_for: null } cancels.
 * It has to be publishable when it's scheduled (title + photos or copy), so
 * a problem shows up now rather than at 9am on the 1st.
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

const SOURCE_KINDS = new Set(['upload', 'instrument_photo', 'ticket_photo', 'instagram']);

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
  return {
    ...post, is_draft: !post.shopify_article_id, photos, instrument,
    url: await blog.storefrontUrl(post.handle), admin_url: adminUrl,
    instagram: await instagramSource(post.id),
  };
}

/**
 * The Instagram post(s) a draft was made from (migration 108): the original
 * caption to write from, and any video that wasn't brought over.
 */
async function instagramSource(postId) {
  const { rows } = await query(
    `SELECT id, kind, caption, posted_at, media, status FROM instagram_posts
      WHERE blog_post_id = $1 AND status = 'drafted' ORDER BY posted_at`,
    [postId],
  );
  if (!rows.length) return [];
  const videoUris = rows.flatMap((r) => (r.media || []).filter((m) => m.kind === 'video').map((m) => m.uri));
  const { rows: files } = videoUris.length
    ? await query('SELECT id, uri FROM instagram_files WHERE uri = ANY($1)', [videoUris])
    : { rows: [] };
  const fileId = new Map(files.map((f) => [f.uri, f.id]));
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    caption: r.caption,
    posted_at: r.posted_at,
    videos: (r.media || []).filter((m) => m.kind === 'video').map((m) => ({
      uri: m.uri,
      url: fileId.has(m.uri) ? `/api/blog/instagram/files/${fileId.get(m.uri)}` : null,
    })),
  }));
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

const { DRAFT_TITLE, assertPublishable } = blog;

/**
 * A past date for a post (past-dating): a real time, not in the future --
 * a future date is what Schedule is for. Returns ISO or null.
 */
function pastDate(v) {
  if (v === null || v === '' || v === undefined) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest('That date doesn’t look right');
  if (d.getTime() > Date.now() + 60 * 1000) throw badRequest('Pick a date in the past — use Schedule for a future one');
  if (d.getFullYear() < 1990) throw badRequest('That date is too far back');
  return d.toISOString();
}

/** A schedule time from the form: a real time, at least a minute out. */
function scheduleTime(v) {
  if (v === null || v === '' || v === undefined) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw badRequest('That schedule time doesn’t look right');
  if (d.getTime() < Date.now() + 60 * 1000) throw badRequest('Pick a time in the future (or just publish it now)');
  if (d.getTime() > Date.now() + 366 * 24 * 3600 * 1000) throw badRequest('Schedule it within the next year');
  return d.toISOString();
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
            -- Shopify only sets the article image at publish, so a draft's
            -- thumbnail is its own featured (else first) photo.
            COALESCE(p.featured_image_url,
                     (SELECT ph.url FROM blog_post_photos ph WHERE ph.post_id = p.id
                       ORDER BY ph.is_featured DESC, ph.sort_order, ph.id LIMIT 1)) AS featured_image_url,
            p.managed, p.needs_copy, p.instrument_id, p.updated_at,
            (p.shopify_article_id IS NULL) AS is_draft, p.scheduled_for, p.schedule_error,
            p.video_pending, p.dated_as_of,
            i.nickname AS instrument_nickname, i.model AS instrument_model, i.year AS instrument_year,
            (SELECT count(*)::int FROM blog_post_photos ph WHERE ph.post_id = p.id) AS photo_count
       FROM blog_posts p LEFT JOIN instruments i ON i.id = p.instrument_id
      ORDER BY (p.shopify_article_id IS NULL) DESC, p.is_published,
               CASE WHEN p.shopify_article_id IS NULL THEN p.updated_at END DESC,
               p.published_at DESC NULLS FIRST, p.id DESC`,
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
  const draft = b.draft === true;
  // A draft can be saved with just about nothing in it.
  const title = text(b.title, 255) || (draft ? DRAFT_TITLE : null);
  if (!title) throw badRequest('Give the post a title');
  const photos = cleanPhotos(b.photos || [], title);
  const bodyText = text(b.body_text, 50000);
  const post = {
    title,
    tags: blog.cleanTags(b.tags),
    author_name: text(b.author_name, 120) || req.user.name,
    is_published: !draft && b.is_published !== false,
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

  const scheduledFor = draft ? scheduleTime(b.scheduled_for) : null;
  if (scheduledFor) assertPublishable(post, photos);
  let cols = { ...post, shopify_article_id: null, handle: null, published_at: null, featured_image_url: null, shopify_updated_at: null };
  if (!draft) {
    assertPublishable(post, photos);
    const publishDate = pastDate(b.publish_date);
    cols = { ...post, ...blog.articleColumns(await blog.pushToShopify({ ...post, publish_date: publishDate }, photos)) };
  }
  const id = await withTransaction(async (client) => {
    const { rows: [row] } = await client.query(
      `INSERT INTO blog_posts (shopify_article_id, title, handle, tags, author_name, is_published, published_at,
                               featured_image_url, managed, body_text, video_url, closing_line, summary,
                               needs_copy, instrument_id, created_by, shopify_updated_at,
                               scheduled_for, scheduled_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
      [cols.shopify_article_id, cols.title, cols.handle, cols.tags, cols.author_name, cols.is_published,
        cols.published_at, cols.featured_image_url, cols.body_text, cols.video_url, cols.closing_line,
        cols.summary, cols.needs_copy, cols.instrument_id, req.user.id, cols.shopify_updated_at,
        scheduledFor, scheduledFor ? req.user.id : null],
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

  const isDraft = !old.shopify_article_id;
  if (isDraft && old.schedule_error === 'Publishing…') {
    throw badRequest('This post is going on the site right now (its schedule) — reload in a moment');
  }
  const publishing = isDraft && b.publish === true;
  if (b.title !== undefined) {
    next.title = text(b.title, 255) || (isDraft ? DRAFT_TITLE : null);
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
    // Instagram video still to look at (migration 108): cleared by hand, or
    // by giving the post a video.
    if (b.video_pending !== undefined) next.video_pending = !!b.video_pending;
    if (next.video_url) next.video_pending = false;
    photos = b.photos !== undefined ? cleanPhotos(b.photos, next.title) : await blog.loadPhotos(old.id);
  } else {
    const off = ['body_text', 'video_url', 'closing_line', 'summary', 'photos', 'author_name']
      .filter((k) => b[k] !== undefined);
    if (off.length) throw badRequest('This post came from the old site — edit its text and photos in Shopify admin');
    if (b.needs_copy !== undefined) next.needs_copy = !!b.needs_copy;
  }

  // Past-dating: on a post that's live, or on a draft as it's published.
  if (b.publish_date !== undefined && b.publish_date !== null && b.publish_date !== '') {
    if (isDraft && !publishing) throw badRequest('Publish it to set its date (or schedule it for later)');
    next.publish_date = pastDate(b.publish_date);
    if (!isDraft && !next.is_published) throw badRequest('Make the post visible on the site to change its date');
  }
  // An Instagram draft goes out dated when it was on Instagram, unless
  // someone picked a date.
  if (publishing && !next.publish_date && old.dated_as_of) next.publish_date = new Date(old.dated_as_of).toISOString();

  // Shopify only needs to hear about what it shows.
  const shopifyChanged = ['title', 'is_published', 'body_text', 'video_url', 'closing_line', 'summary', 'author_name']
    .some((k) => next[k] !== old[k])
    || JSON.stringify(next.tags) !== JSON.stringify(old.tags)
    || (old.managed && b.photos !== undefined)
    || !!next.publish_date;
  // Scheduling a draft (or cancelling its schedule).
  if (b.scheduled_for !== undefined) {
    if (!isDraft) throw badRequest('This post is already on the site');
    next.scheduled_for = publishing ? null : scheduleTime(b.scheduled_for);
    if (next.scheduled_for) {
      next.scheduled_by = req.user.id;
      next.schedule_error = null;
    }
  }
  // A scheduled draft has to stay publishable as it's edited.
  if (isDraft && !publishing && next.scheduled_for) assertPublishable(next, photos || []);

  if (publishing) {
    next.scheduled_for = null;
    next.schedule_error = null;
    // A draft goes on the site: create its article, visible unless asked not to.
    next.is_published = b.is_published !== false;
    assertPublishable(next, photos || []);
    Object.assign(next, blog.articleColumns(await blog.pushToShopify(next, photos || [])));
  } else if (isDraft) {
    next.is_published = false; // a draft isn't on the site until it's published
  } else if (shopifyChanged) {
    Object.assign(next, blog.articleColumns(await blog.pushToShopify(next, photos || [])));
  }

  await withTransaction(async (client) => {
    // The scheduler may have published it since it was read: don't write a
    // stale "still a draft" over that.
    const { rowCount } = await client.query(
      `UPDATE blog_posts SET title = $2, handle = $3, tags = $4, author_name = $5, is_published = $6,
              published_at = $7, featured_image_url = $8, body_text = $9, video_url = $10, closing_line = $11,
              summary = $12, needs_copy = $13, instrument_id = $14, shopify_updated_at = $15,
              shopify_article_id = $16, scheduled_for = $17, scheduled_by = $18, schedule_error = $19,
              video_pending = $21, updated_at = now()
        WHERE id = $1 AND shopify_article_id IS NOT DISTINCT FROM $20`,
      [old.id, next.title, next.handle, next.tags, next.author_name, next.is_published, next.published_at,
        next.featured_image_url, next.body_text, next.video_url, next.closing_line, next.summary,
        next.needs_copy, next.instrument_id, next.shopify_updated_at, next.shopify_article_id,
        next.scheduled_for, next.scheduled_by, next.schedule_error, old.shopify_article_id, !!next.video_pending],
    );
    if (!rowCount) throw badRequest('This post was just published by its schedule — reload to see it');
    if (old.managed && b.photos !== undefined) await savePhotos(client, old.id, photos);
  });
  res.json(await postDetail(old.id));
}));

router.delete('/posts/:id(\\d+)', asyncHandler(async (req, res) => {
  const post = await loadPost(req.params.id);
  if (!post.managed) throw badRequest('Posts from the old site can only be deleted in Shopify admin');
  if (post.shopify_article_id) await blog.deleteArticle(post.shopify_article_id);
  await withTransaction(async (client) => {
    // Instagram posts it was made from (or marked as covered by) go back on
    // the catch-up list rather than silently dropping off it.
    await client.query(
      `UPDATE instagram_posts SET status = 'new', blog_post_id = NULL, skip_reason = NULL, draft_group = NULL,
              draft_options = NULL, updated_at = now()
        WHERE blog_post_id = $1`,
      [post.id],
    );
    await client.query('DELETE FROM blog_posts WHERE id = $1', [post.id]);
  });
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

