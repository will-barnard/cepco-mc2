'use strict';

/**
 * One way to name, download and share any photo in MC2 (Dec 2026).
 *
 * Photos live in three tables, each with its own /view route:
 *   i<id>  instrument_photos   (inventory photo sets)
 *   t<id>  ticket_attachments  (ticket photos; progress updates snapshot these)
 *   q<id>  qc_attachments      (QC round photos)
 * A "ref" is that letter plus the row id. The shared photo UI (PhotoTile /
 * PhotoSelectBar / PhotoLightbox on the frontend) only deals in refs, so
 * download, zip and share work the same on every photo grid.
 *
 * Share links never expire, by design ("it's just photos of pianos"):
 * the public URL carries an HMAC of the ref, so it needs no table and can't
 * be guessed from the id. The catch is that there's no per-photo revoke --
 * deleting the photo kills its link, and changing PHOTO_SHARE_SECRET kills
 * every link at once. The secret falls back to JWT_SECRET, so set
 * PHOTO_SHARE_SECRET before ever rotating the JWT secret or the links die
 * with the sessions.
 */

const crypto = require('crypto');
const { query } = require('../db');
const { badRequest, notFound } = require('../middleware/errors');
const storage = require('../storage');
const config = require('../config');
const inv = require('./inventory');
const { createZipWriter } = require('./zipStream');

// Context columns let a download be named "R-0012-Blitzen-front.jpg" or
// "ticket-482-..." rather than "IMG_4411.jpg".
const KINDS = {
  i: {
    sql: `SELECT p.id, p.storage_key, p.content_type, p.file_name, p.caption, p.uploaded_at,
                 i.id AS instrument_id, i.family, i.nickname, i.model
            FROM instrument_photos p JOIN instruments i ON i.id = p.instrument_id
           WHERE p.id = ANY($1::int[])`,
    context: (r) => [inv.stockNumber({ id: r.instrument_id, family: r.family }), r.nickname || r.model],
  },
  t: {
    sql: `SELECT id, ticket_id, storage_key, content_type, file_name, caption, uploaded_at
            FROM ticket_attachments WHERE id = ANY($1::int[])`,
    context: (r) => [`ticket-${r.ticket_id}`],
  },
  q: {
    sql: `SELECT id, ticket_id, qc_check_id, storage_key, content_type, file_name, caption, uploaded_at
            FROM qc_attachments WHERE id = ANY($1::int[])`,
    context: (r) => [`ticket-${r.ticket_id}`, 'QC'],
  },
};

const MAX_REFS = 200;

function parseRef(ref) {
  const m = /^([itq])(\d{1,10})$/.exec(String(ref || '').trim());
  if (!m) throw badRequest(`Not a photo reference: ${String(ref).slice(0, 40)}`);
  return { kind: m[1], id: Number(m[2]), ref: `${m[1]}${Number(m[2])}` };
}

/** "i12,t40" or ['i12','t40'] -> unique parsed refs, order kept. */
function parseRefs(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    if (!String(raw).trim()) continue;
    const r = parseRef(raw);
    if (!seen.has(r.ref)) { seen.add(r.ref); out.push(r); }
  }
  if (!out.length) throw badRequest('No photos given');
  if (out.length > MAX_REFS) throw badRequest(`At most ${MAX_REFS} photos at a time`);
  return out;
}

/**
 * Rows for `refs`, in the order given (the page's order, so a zip numbers
 * the files the way they were laid out). Missing ones are an error, not
 * skipped -- a stale page shouldn't quietly download less than it showed.
 */
async function loadPhotos(refs) {
  const byKind = {};
  for (const r of refs) (byKind[r.kind] = byKind[r.kind] || []).push(r.id);
  const found = new Map();
  await Promise.all(Object.entries(byKind).map(async ([kind, ids]) => {
    const { rows } = await query(KINDS[kind].sql, [ids]);
    for (const row of rows) found.set(`${kind}${row.id}`, { ...row, ref: `${kind}${row.id}`, kind });
  }));
  const missing = refs.filter((r) => !found.has(r.ref));
  if (missing.length) {
    throw notFound(`${missing.length === 1 ? 'A photo has' : `${missing.length} photos have`} been deleted -- reload the page`);
  }
  return refs.map((r) => found.get(r.ref));
}

// --- names ------------------------------------------------------------------
const slug = (s) => String(s || '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
const EXT = { 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf' };
function extOf(row) {
  if (EXT[row.content_type]) return EXT[row.content_type];
  if (/^image\//.test(row.content_type || '')) return '.jpg';
  const m = /\.(\w{1,5})$/.exec(row.file_name || '');
  return m ? `.${m[1].toLowerCase()}` : '';
}
const baseName = (row) => slug(row.caption) || slug((row.file_name || '').replace(/\.\w+$/, '')) || `photo-${row.id}`;
const contextOf = (row) => KINDS[row.kind].context(row).map(slug).filter(Boolean).join('-');
const fileNameOf = (row) => [contextOf(row), baseName(row)].filter(Boolean).join('-') + extOf(row);
const isImage = (row) => /^image\//.test(row.content_type || '');

// --- sending ------------------------------------------------------------------
function assertReadable() {
  if (!storage.readObject) throw badRequest('This storage driver cannot read files back');
}

/** One file as a download. */
async function sendFile(res, row) {
  assertReadable();
  const data = await storage.readObject(row.storage_key);
  res.set('Content-Type', row.content_type || 'application/octet-stream');
  res.set('Content-Disposition', `attachment; filename="${fileNameOf(row)}"`);
  res.set('Cache-Control', 'private, max-age=300');
  res.send(data);
}

/**
 * Many files as a streamed .zip. `label` names the zip; without one, the
 * photos' shared context ("R-0012-Blitzen") if they all have the same one.
 */
async function sendZip(res, rows, label) {
  assertReadable();
  const contexts = [...new Set(rows.map(contextOf))];
  const name = slug(label) || (contexts.length === 1 && contexts[0]) || 'mc2';
  res.set('Content-Type', 'application/zip');
  res.set('Content-Disposition', `attachment; filename="${name}-${rows.length}-photos.zip"`);
  const zip = createZipWriter(res);
  const used = new Set();
  for (const [i, row] of rows.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const data = await storage.readObject(row.storage_key);
    const ext = extOf(row);
    let name = `${String(i + 1).padStart(2, '0')}-${baseName(row)}${ext}`;
    while (used.has(name)) name = name.replace(new RegExp(`${ext.replace('.', '\\.')}$`), `_${i}${ext}`);
    used.add(name);
    zip.addFile(name, data, new Date(row.uploaded_at));
  }
  zip.finish();
}

// --- share links ------------------------------------------------------------
const shareSecret = () => process.env.PHOTO_SHARE_SECRET || config.jwtSecret;
const sign = (ref) => crypto.createHmac('sha256', shareSecret())
  .update(`mc2-photo-share:${ref}`).digest('base64url').slice(0, 22);

/** Public path for a photo row (images only). Extension helps link previews. */
function sharePath(row) {
  return `/api/public/photos/${row.ref}-${sign(row.ref)}${extOf(row) || '.jpg'}`;
}

/** Token from the public URL -> parsed ref, or null if it doesn't verify. */
function verifyToken(token) {
  const m = /^([itq]\d{1,10})-([\w-]{22})(?:\.\w{1,5})?$/.exec(String(token || ''));
  if (!m) return null;
  const expected = Buffer.from(sign(m[1]));
  const given = Buffer.from(m[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  return parseRef(m[1]);
}

module.exports = {
  parseRef, parseRefs, loadPhotos, sendFile, sendZip, sharePath, verifyToken, isImage, fileNameOf,
};
