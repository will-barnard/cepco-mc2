'use strict';

/**
 * Signed-in photo actions shared by every photo grid (services/photoRefs.js
 * explains the "i12 / t40 / q7" refs). The frontend's PhotoSelectBar and
 * PhotoLightbox are the only callers.
 */

const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler, badRequest } = require('../middleware/errors');
const photos = require('../services/photoRefs');

const router = express.Router();
router.use(requireAuth);

/**
 * GET /api/photos/download?refs=i12,i13,t40[&name=...]
 * One photo -> the file itself; more -> a .zip. A GET (not a POST body) so
 * the browser treats it as a normal download: nothing held in page memory,
 * and the shop iPad hands it to Files like any other file.
 */
router.get('/download', asyncHandler(async (req, res) => {
  const rows = await photos.loadPhotos(photos.parseRefs(req.query.refs));
  if (rows.length === 1) return photos.sendFile(res, rows[0]);
  return photos.sendZip(res, rows, req.query.name);
}));

/** GET /api/photos/:ref/download -- the lightbox's Download button. */
router.get('/:ref/download', asyncHandler(async (req, res) => {
  const [row] = await photos.loadPhotos([photos.parseRef(req.params.ref)]);
  return photos.sendFile(res, row);
}));

/**
 * POST /api/photos/share-links { refs: [...] } -> { links: { ref: path } }
 * Paths, not full URLs: the browser prefixes its own origin, which is
 * always the address people already reach MC2 at. Non-images (a PDF quote
 * on a ticket) get no link -- these are for photos of instruments.
 */
router.post('/share-links', asyncHandler(async (req, res) => {
  const rows = await photos.loadPhotos(photos.parseRefs(req.body?.refs));
  const links = {};
  const skipped = [];
  for (const row of rows) {
    if (photos.isImage(row)) links[row.ref] = photos.sharePath(row);
    else skipped.push(row.ref);
  }
  if (!Object.keys(links).length) throw badRequest('Only photos can be shared by link');
  res.json({ links, skipped });
}));

module.exports = router;
