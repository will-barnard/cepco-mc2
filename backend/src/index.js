'use strict';

const express = require('express');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const config = require('./config');
const { pool, waitForDatabase } = require('./db');
const { errorHandler } = require('./middleware/errors');
const { migrate } = require('./scripts/migrate');
const { seed } = require('./scripts/seed');
const ceppyScheduler = require('./services/ceppyScheduler');
const recurringTickets = require('./services/recurringTickets');
const xeroScheduler = require('./services/xeroScheduler');
const blogScheduler = require('./services/blogScheduler');
const instagramDrafts = require('./services/instagramDrafts');
const instagramImport = require('./services/instagramImport');
const shopifyOrders = require('./services/shopifyOrders');

const app = express();

app.set('trust proxy', 1); // behind Beachhead's nginx-proxy
// Shopify webhook HMAC verification needs the exact raw bytes Shopify
// signed — capture them alongside the normal parse rather than adding a
// second body-parsing path just for that one route.
app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
}));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(cors({ origin: true, credentials: true }));

// Health check — Beachhead polls /healthz through the frontend proxy.
app.get('/healthz', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, service: 'cepco-mc2-backend', db: 'up' });
  } catch (err) {
    res.status(503).json({ ok: false, db: 'down' });
  }
});
app.get('/api/healthz', (req, res) => res.json({ ok: true }));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/employees', require('./routes/employees'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/instruments', require('./routes/instruments'));
// Unified inventory (migration 072): shop stock, the old fleet, consignments,
// photo sets and parts & accessories.
app.use('/api/inventory', require('./routes/inventory'));
app.use('/api/rentals', require('./routes/rentals'));
app.use('/api/purchases', require('./routes/purchases'));
app.use('/api/shopify', require('./routes/shopifyWebhooks'));
// Settings -> Shopify orders. Its own prefix, not /api/shopify/*: that
// router HMAC-checks every request as a webhook.
app.use('/api/shopify-orders', require('./routes/shopifyOrders'));
app.use('/api/restoration-intake', require('./routes/restorationIntake'));
// Before /api/tickets: see routes/ticketNotes.js's header.
app.use('/api/tickets/:ticketId/notes', require('./routes/ticketNotes'));
app.use('/api/tickets', require('./routes/tickets'));
app.use('/api/ticket-links', require('./routes/ticketLinks'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/estimates', require('./routes/estimates'));
app.use('/api/quotes', require('./routes/quotes'));
app.use('/api/public/quotes', require('./routes/publicQuotes'));
app.use('/api/public/assets', require('./routes/publicAssets'));
app.use('/api/progress-updates', require('./routes/progressUpdates'));
app.use('/api/public/progress-updates', require('./routes/publicProgressUpdates'));
app.use('/api/procedures', require('./routes/procedures'));
app.use('/api/hours', require('./routes/hours'));
app.use('/api/qc', require('./routes/qc'));
app.use('/api/attachments', require('./routes/attachments'));
// Download / zip / share for every kind of photo (services/photoRefs.js).
app.use('/api/photos', require('./routes/photos'));
app.use('/api/public/photos', require('./routes/publicPhotos'));
app.use('/api/parts', require('./routes/parts'));
app.use('/api/shipments', require('./routes/shipments'));
app.use('/api/invoices', require('./routes/invoices'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/ceppys', require('./routes/ceppys'));
app.use('/api/lunch', require('./routes/fridayLunch'));
// Before /api/blog: the Instagram catch-up (migration 108) is its own router.
app.use('/api/blog/instagram', require('./routes/blogInstagram'));
app.use('/api/blog', require('./routes/blog'));
app.use('/api/xero', require('./routes/xero'));
app.use('/api/recurring-ticket-templates', require('./routes/recurringTicketTemplates'));
app.use('/api/instrument-models', require('./routes/instrumentModels'));

app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint' }));
app.use(errorHandler);

async function start() {
  await waitForDatabase();
  await migrate();
  await seed();

  app.listen(config.port, '0.0.0.0', () => {
    console.log(`[cepco-mc2] backend listening on :${config.port} (${config.env})`);
  });

  ceppyScheduler.start();
  recurringTickets.start();
  xeroScheduler.start();
  // Scheduled blog drafts go on the site at their time (migration 107).
  blogScheduler.start();
  // Instagram catch-up (migration 108): an import a restart cut off is
  // marked as such, and queued drafts carry on.
  instagramImport.markInterrupted().catch((err) => console.error('[instagram]', err.message));
  instagramDrafts.start();
  // Duplicate rules changed since waiting posts were last scored: re-score.
  require('./services/instagramMatch').recheckIfStale().catch((err) => console.error('[instagram] re-check:', err.message));
  // Photo check (migration 110): fingerprint photos not done yet, if any
  // Instagram posts are waiting for a decision.
  require('./services/photoMatch').startIfWaiting().catch((err) => console.error('[photos] start:', err.message));
  // Retries for Shopify order steps that failed, runs a restart cut off,
  // and Xero notes waiting on a customer link (services/shopifyOrders.js).
  shopifyOrders.start();
}

const shutdown = async (signal) => {
  console.log(`[cepco-mc2] ${signal} received, shutting down`);
  await pool.end().catch(() => {});
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

if (require.main === module) {
  start().catch((err) => {
    console.error('[cepco-mc2] failed to start', err);
    process.exit(1);
  });
}

module.exports = app;
