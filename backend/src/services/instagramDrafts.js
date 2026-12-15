'use strict';

/**
 * Instagram posts -> Workshop Blog drafts (migration 108).
 *
 * "Make drafts" queues posts rather than doing the work in the request:
 * every photo goes up to Shopify Files and Shopify takes a few seconds to
 * process each one, so a hundred posts is a long job. This worker takes the
 * queue one draft at a time (posts queued together with the same
 * draft_group become one draft -- "Combine into one post").
 *
 * A draft from Instagram is an ordinary MC2 draft (managed, no Shopify
 * article yet) with:
 *   - the photos, in Instagram's order, first one featured
 *   - the cleaned caption as its copy (captions oldest first when combined),
 *     needs_copy on when that copy is thin
 *   - dated_as_of = when it was on Instagram (the newest, when combined), so
 *     publishing dates it then rather than today
 *   - video_pending when the Instagram post had video, which isn't brought
 *     over -- someone looks at it later and adds a YouTube link or clears it
 *   - author left blank: it goes out as the shop, like the old posts
 *
 * Nothing goes on the site: publishing stays a person's call, from the
 * draft, as with any other.
 *
 * Restarts: a group left 'working' is queued again at startup. If it had
 * got as far as uploading photos, those files are uploaded again (Shopify
 * Files may hold a stray copy); the draft itself is only created once.
 */

const { query, withTransaction } = require('../db');
const storage = require('../storage');
const blog = require('./blog');
const ig = require('./instagramExport');

const TICK_MS = 5000;
const THIN_COPY = 200;   // characters: shorter than this, the draft "needs copy"

let timer = null;
let busy = false;

async function claimNext() {
  return withTransaction(async (client) => {
    const { rows: [first] } = await client.query(
      `SELECT id, draft_group FROM instagram_posts WHERE status = 'queued'
        ORDER BY queued_at, posted_at LIMIT 1 FOR UPDATE SKIP LOCKED`,
    );
    if (!first) return null;
    const { rows } = await client.query(
      `UPDATE instagram_posts SET status = 'working', status_error = NULL, updated_at = now()
        WHERE status = 'queued' AND (id = $1 OR (draft_group IS NOT NULL AND draft_group = $2))
        RETURNING *`,
      [first.id, first.draft_group],
    );
    return rows.sort((a, b) => new Date(a.posted_at) - new Date(b.posted_at));
  });
}

async function fileFor(uri) {
  const { rows: [f] } = await query('SELECT * FROM instagram_files WHERE uri = $1', [uri]);
  return f || null;
}

async function makeDraft(posts) {
  const opts = posts.find((p) => p.draft_options)?.draft_options || {};
  const newest = posts[posts.length - 1];
  const title = String(opts.title || newest.suggested_title || posts[0].suggested_title || blog.DRAFT_TITLE).slice(0, 255);

  // Photos, uploaded in order. A missing file is a part of the export that
  // hasn't been uploaded yet: stop rather than make a post with gaps.
  const photos = [];
  for (const p of posts) {
    for (const m of p.media || []) {
      if (m.kind !== 'image') continue;
      // eslint-disable-next-line no-await-in-loop
      const f = await fileFor(m.uri);
      if (!f) throw new Error(`A photo (${m.uri}) isn’t in MC2 yet — it's in a part of the export that hasn’t been uploaded`);
      if (f.driver !== storage.name) throw new Error('A photo is stored somewhere this server can’t read');
      // eslint-disable-next-line no-await-in-loop
      const buffer = await storage.readObject(f.storage_key);
      const alt = `${title} – photo ${photos.length + 1}`;
      // eslint-disable-next-line no-await-in-loop
      const up = await blog.uploadImage({ buffer, filename: m.uri.split('/').pop(), mimeType: f.content_type, alt });
      photos.push({
        shopify_file_id: up.shopify_file_id, url: up.url, alt, sort_order: photos.length,
        is_featured: photos.length === 0, source_kind: 'instagram', source_id: f.id,
      });
    }
  }

  const copy = posts.map((p) => ig.cleanCaption(p.caption)).filter(Boolean).join('\n\n');
  const tags = blog.cleanTags(Array.isArray(opts.tags) ? opts.tags : posts.flatMap((p) => p.suggested_tags || []));
  const instrumentId = opts.instrument_id !== undefined ? opts.instrument_id
    : (posts.map((p) => p.suggested_instrument_id).find(Boolean) || null);
  const hasVideo = posts.some((p) => p.video_count > 0);

  return withTransaction(async (client) => {
    if (instrumentId) {
      const { rows } = await client.query('SELECT id FROM instruments WHERE id = $1', [instrumentId]);
      if (!rows[0]) throw new Error('The instrument picked for this post no longer exists');
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO blog_posts (title, tags, author_name, is_published, managed, body_text, needs_copy,
                               instrument_id, created_by, dated_as_of, video_pending)
       VALUES ($1, $2, NULL, FALSE, TRUE, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [title, tags, copy || null, copy.length < THIN_COPY, instrumentId, newest.queued_by,
        newest.posted_at, hasVideo],
    );
    for (const p of photos) {
      // eslint-disable-next-line no-await-in-loop
      await client.query(
        `INSERT INTO blog_post_photos (post_id, shopify_file_id, url, alt, sort_order, is_featured, source_kind, source_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [row.id, p.shopify_file_id, p.url, p.alt, p.sort_order, p.is_featured, p.source_kind, p.source_id],
      );
    }
    await client.query(
      `UPDATE instagram_posts SET status = 'drafted', blog_post_id = $2, status_error = NULL, updated_at = now()
        WHERE id = ANY($1)`,
      [posts.map((p) => p.id), row.id],
    );
    return row.id;
  });
}

async function tick() {
  if (busy) return;
  busy = true;
  try {
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const posts = await claimNext();
      if (!posts || !posts.length) break;
      try {
        // eslint-disable-next-line no-await-in-loop
        const id = await makeDraft(posts);
        console.log(`[instagram] drafted blog post ${id} from ${posts.length} Instagram post(s)`);
      } catch (err) {
        console.error('[instagram] draft failed:', err.message);
        // eslint-disable-next-line no-await-in-loop
        await query(
          "UPDATE instagram_posts SET status = 'error', status_error = $2, updated_at = now() WHERE id = ANY($1)",
          [posts.map((p) => p.id), err.message || 'Unknown error'],
        );
      }
    }
  } catch (err) {
    console.error('[instagram] draft worker:', err);
  } finally {
    busy = false;
  }
}

/** Check now instead of at the next tick (after something's been queued). */
function kick() { setImmediate(tick); }

async function start() {
  if (timer) return;
  try {
    await query("UPDATE instagram_posts SET status = 'queued' WHERE status = 'working'");
  } catch (err) {
    console.error('[instagram] draft worker startup:', err.message);
  }
  timer = setInterval(tick, TICK_MS);
  kick();
}

module.exports = { start, kick, THIN_COPY };
