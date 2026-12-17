'use strict';

/**
 * Instagram export zip -> instagram_posts + instagram_files (migration 108).
 *
 * The upload route saves the zip to a temp file, makes an instagram_imports
 * row and calls processUpload() without waiting: a full export is hundreds
 * of MB to a few GB, and copying every photo into storage takes minutes. The
 * page polls the import row.
 *
 * Parts: a big export comes as several zips, and the posts JSON may be in
 * one part while the photos are in another. So every post file under
 * media/posts and media/reels is stored whichever part it's in, and posts
 * are joined to their files by path. Upload the parts in any order.
 *
 * Re-uploading is safe: posts are keyed by their first file's path and files
 * by their own, so a second upload of the same export adds nothing (and
 * never touches a post someone has already drafted or skipped).
 */

const fsp = require('fs/promises');
const { query } = require('../db');
const storage = require('../storage');
const zipRead = require('./zipRead');
const ig = require('./instagramExport');
const match = require('./instagramMatch');

const MAX_FILE_BYTES = 500 * 1024 * 1024;

const storedFile = /^media\/(posts|reels)\//;

async function finish(importId, cols) {
  await query(
    `UPDATE instagram_imports SET status = $2, posts_found = $3, posts_new = $4, files_stored = $5,
            error = $6, finished_at = now() WHERE id = $1`,
    [importId, cols.status, cols.posts_found || 0, cols.posts_new || 0, cols.files_stored || 0, cols.error || null],
  );
}

async function storeFile(zip, entry, uri) {
  const kind = ig.mediaKind(uri);
  const buffer = await zip.read(entry);
  const key = `instagram/${uri.replace(/^media\//, '').replace(/[^\w./-]+/g, '_')}`;
  const contentType = ig.contentTypeFor(uri);
  await storage.putObject({ key, buffer, contentType });
  const { rowCount } = await query(
    `INSERT INTO instagram_files (uri, kind, storage_key, driver, content_type, bytes)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (uri) DO NOTHING`,
    [uri, kind, key, storage.name, contentType, buffer.length],
  );
  return rowCount;
}

async function processUpload(importId, filePath, { removeFile = true } = {}) {
  let zip;
  const counts = { posts_found: 0, posts_new: 0, files_stored: 0 };
  try {
    zip = await zipRead.open(filePath);

    // 1. Posts, from whatever posts JSON this part has.
    const posts = [];
    for (const entry of zip.entries) {
      const kind = ig.postsFileKind(entry.name);
      if (!kind) continue;
      // eslint-disable-next-line no-await-in-loop
      const text = (await zip.read(entry)).toString('utf8');
      let json;
      try { json = JSON.parse(text); } catch {
        if (/^\s*</.test(text)) throw new Error('This export is in HTML format — request it again from Instagram and pick JSON');
        throw new Error(`${entry.name} isn’t valid JSON`);
      }
      posts.push(...ig.parsePostsFile(json, kind));
    }
    if (!posts.length && zip.entries.some((e) => /\.html$/i.test(e.name)) && !zip.entries.some((e) => /\.json$/i.test(e.name))) {
      throw new Error('This export is in HTML format — request it again from Instagram and pick JSON');
    }
    counts.posts_found = posts.length;
    for (const p of posts) {
      // eslint-disable-next-line no-await-in-loop
      const { rowCount } = await query(
        `INSERT INTO instagram_posts (source_key, kind, caption, posted_at, media, image_count, video_count, import_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (source_key) DO NOTHING`,
        [p.source_key, p.kind, p.caption || null, p.posted_at, JSON.stringify(p.media),
          p.media.filter((m) => m.kind === 'image').length, p.media.filter((m) => m.kind === 'video').length, importId],
      );
      counts.posts_new += rowCount;
    }

    // 2. Files: every post/reel file in this part that MC2 doesn't have yet.
    const { rows } = await query('SELECT uri FROM instagram_files');
    const have = new Set(rows.map((r) => r.uri));
    for (const entry of zip.entries) {
      const uri = ig.normUri(entry.name);
      if (!storedFile.test(uri) || !ig.mediaKind(uri) || have.has(uri)) continue;
      if (entry.size > MAX_FILE_BYTES) {
        console.warn(`[instagram] skipping ${uri}: ${Math.round(entry.size / 1048576)} MB is over the limit`);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      counts.files_stored += await storeFile(zip, entry, uri);
      have.add(uri);
      if (counts.files_stored % 50 === 0) {
        // eslint-disable-next-line no-await-in-loop
        await query('UPDATE instagram_imports SET posts_found = $2, posts_new = $3, files_stored = $4 WHERE id = $1',
          [importId, counts.posts_found, counts.posts_new, counts.files_stored]);
      }
    }
    if (!counts.posts_found && !counts.files_stored) {
      throw new Error('Found no Instagram posts or post photos in this zip — is it the “Export your information” download?');
    }

    // 3. MC2's guesses for anything new, then duplicates for everything waiting.
    // The blog first, so tag guesses know the blog's tags.
    if (counts.posts_new) {
      await match.syncBlog();
      await match.refreshSuggestions();
      await match.refreshDuplicates({ sync: false });
    }
    await finish(importId, { status: 'done', ...counts });
    // Then the photo check in the background (fingerprints the new photos,
    // re-scores with "Same photo", suggests instruments from inventory photos).
    // eslint-disable-next-line global-require
    if (counts.files_stored || counts.posts_new) require('./photoMatch').start();
  } catch (err) {
    console.error(`[instagram] import ${importId} failed:`, err);
    await finish(importId, { status: 'error', ...counts, error: err.message }).catch(() => {});
  } finally {
    if (zip) await zip.close().catch(() => {});
    if (removeFile) await fsp.unlink(filePath).catch(() => {});
  }
}

/** At startup: an import that was mid-way when the server stopped has lost its temp file. */
async function markInterrupted() {
  await query(
    `UPDATE instagram_imports SET status = 'error', finished_at = now(),
            error = 'The server restarted while this was importing — upload the zip again (nothing is doubled up)'
      WHERE status = 'processing'`,
  );
}

module.exports = { processUpload, markInterrupted };
