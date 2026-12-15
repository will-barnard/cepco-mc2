'use strict';

/**
 * Import an Instagram export zip from the server's own disk -- for an
 * export too big to upload through the browser (or a proxy in front of MC2
 * with a smaller upload limit). Same import as More -> Blog -> From
 * Instagram -> Upload; the zip is left where it is.
 *
 *   docker cp instagram-export.zip <backend container>:/tmp/
 *   docker exec <backend container> node backend/src/scripts/importInstagram.js /tmp/instagram-export.zip
 */

const path = require('path');
const { query, pool } = require('../db');
const importer = require('../services/instagramImport');

async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Usage: node src/scripts/importInstagram.js <export.zip>');
  const { rows: [imp] } = await query(
    'INSERT INTO instagram_imports (file_name) VALUES ($1) RETURNING id', [path.basename(file)],
  );
  await importer.processUpload(imp.id, path.resolve(file), { removeFile: false });
  const { rows: [done] } = await query('SELECT * FROM instagram_imports WHERE id = $1', [imp.id]);
  console.log(`[instagram] ${done.status}: ${done.posts_found} posts in the zip, ${done.posts_new} new, ${done.files_stored} files stored${done.error ? ` — ${done.error}` : ''}`);
  if (done.status !== 'done') process.exitCode = 1;
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; }).finally(() => pool.end());
