'use strict';

/**
 * Public photo links -- GET /api/public/photos/<ref>-<signature>.jpg
 *
 * No requireAuth: the point is a link you can text to a customer or paste
 * into a listing. Each link is signed (services/photoRefs.js), never
 * expires, and stops working only when the photo is deleted or the share
 * secret changes. Only images are served, whatever table they're in.
 *
 * GCS: redirect to a freshly signed URL each time (the bucket stays
 * private; the redirect is short-cached since the signed URL itself only
 * lives 15 minutes). Local driver: stream the bytes.
 */

const express = require('express');
const { asyncHandler, notFound } = require('../middleware/errors');
const storage = require('../storage');
const photos = require('../services/photoRefs');

const router = express.Router();

router.get('/:token', asyncHandler(async (req, res) => {
  const ref = photos.verifyToken(req.params.token);
  // Same answer for a bad signature and a deleted photo: nothing to probe.
  if (!ref) throw notFound('Photo not found');
  let row;
  try {
    [row] = await photos.loadPhotos([ref]);
  } catch {
    throw notFound('Photo not found');
  }
  if (!photos.isImage(row)) throw notFound('Photo not found');

  res.set('X-Robots-Tag', 'noindex');
  if (storage.supportsDirectUpload) {
    res.set('Cache-Control', 'public, max-age=300');
    return res.redirect(302, await storage.getDownloadUrl(row.storage_key));
  }
  const data = await storage.readObject(row.storage_key);
  res.set('Content-Type', row.content_type);
  res.set('Content-Disposition', `inline; filename="${photos.fileNameOf(row)}"`);
  res.set('Cache-Control', 'public, max-age=86400');
  return res.send(data);
}));

module.exports = router;
