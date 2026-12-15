'use strict';

/**
 * Publishes scheduled blog drafts (migration 107) when their time comes.
 * Same plain in-process once-a-minute check as services/xeroScheduler.js;
 * the first tick runs at startup, so a post whose time passed while the
 * server was down goes out as soon as it's back.
 *
 * Each post is claimed before Shopify hears about it (scheduled_for is
 * cleared and schedule_error says "publishing" in its own commit), so a
 * crash or a second server can never publish it twice -- at worst a post is
 * left as a draft saying the publish was interrupted, to be checked against
 * Shopify and published by hand.
 *
 * If it can't go out (no title, nothing in it, Shopify refused), the post
 * stays a draft with the reason on it, and whoever scheduled it gets an
 * email.
 */

const { query } = require('../db');
const config = require('../config');
const blog = require('./blog');
const { sendEmail } = require('../mailer');

const CHECK_INTERVAL_MS = 60_000;
const IN_FLIGHT = 'Publishing…';
const INTERRUPTED = 'Publishing was interrupted. Check whether the post is on the site (Refresh from Shopify) before publishing it again.';

const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function tellScheduler(post, reason) {
  if (!post.scheduled_by) return;
  try {
    const { rows: [e] } = await query('SELECT name, email FROM employees WHERE id = $1 AND active', [post.scheduled_by]);
    if (!e || !e.email) return;
    const link = config.appBaseUrl ? `${config.appBaseUrl}/blog/${post.id}` : null;
    await sendEmail({
      to: e.email,
      subject: `Blog post didn't publish: ${post.title}`,
      html: `<p>Hi ${escapeHtml(e.name.split(' ')[0])},</p>
        <p>“${escapeHtml(post.title)}” was scheduled to go on the Workshop Blog but didn't:</p>
        <p style="padding:10px 14px;background:#f4f4f5;border-radius:6px">${escapeHtml(reason)}</p>
        <p>It's still saved as a draft in MC2.${link ? ` <a href="${link}">Open it</a> to fix it, then publish or reschedule.` : ''}</p>`,
    });
  } catch (err) {
    console.error(`[blog] couldn't email about post ${post.id}:`, err.message);
  }
}

async function publishOne(id) {
  // Claim it: only one tick (or server) gets past this.
  const { rows: [post] } = await query(
    `UPDATE blog_posts SET scheduled_for = NULL, schedule_error = $2, updated_at = now()
      WHERE id = $1 AND scheduled_for <= now() AND shopify_article_id IS NULL
      RETURNING *`,
    [id, IN_FLIGHT],
  );
  if (!post) return;

  try {
    const photos = await blog.loadPhotos(post.id);
    // An Instagram draft (migration 108) keeps the date it was on Instagram.
    const next = { ...post, is_published: true, publish_date: post.dated_as_of || null };
    blog.assertPublishable(next, photos);
    const cols = blog.articleColumns(await blog.pushToShopify(next, photos));
    await query(
      `UPDATE blog_posts SET shopify_article_id = $2, handle = $3, tags = $4, is_published = $5, published_at = $6,
              featured_image_url = $7, shopify_updated_at = $8, schedule_error = NULL, updated_at = now()
        WHERE id = $1`,
      [post.id, cols.shopify_article_id, cols.handle, cols.tags, cols.is_published, cols.published_at,
        cols.featured_image_url, cols.shopify_updated_at],
    );
    console.log(`[blog] published scheduled post ${post.id} “${post.title}”`);
  } catch (err) {
    const reason = err.message || 'Unknown error';
    await query('UPDATE blog_posts SET schedule_error = $2 WHERE id = $1', [post.id, reason]);
    console.error(`[blog] scheduled post ${post.id} didn't publish:`, reason);
    await tellScheduler(post, reason);
  }
}

async function tick() {
  try {
    const { rows } = await query(
      `SELECT id FROM blog_posts
        WHERE scheduled_for <= now() AND shopify_article_id IS NULL
        ORDER BY scheduled_for`,
    );
    for (const r of rows) {
      // eslint-disable-next-line no-await-in-loop
      await publishOne(r.id);
    }
  } catch (err) {
    console.error('[blog] scheduler tick failed', err);
  }
}

/** Startup only: a claim left "in flight" by a restart can't still be running. */
async function markInterrupted() {
  try {
    await query('UPDATE blog_posts SET schedule_error = $2 WHERE schedule_error = $1 AND shopify_article_id IS NULL',
      [IN_FLIGHT, INTERRUPTED]);
  } catch (err) {
    console.error('[blog] scheduler startup check failed', err);
  }
}

function start() {
  markInterrupted().then(tick);
  return setInterval(tick, CHECK_INTERVAL_MS);
}

module.exports = { start, tick };
