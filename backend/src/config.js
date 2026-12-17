'use strict';

const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));

const config = {
  env: process.env.NODE_ENV || 'development',
  port: int(process.env.PORT, 3001),

  db: {
    host: process.env.DB_HOST || 'localhost',
    port: int(process.env.DB_PORT, 5432),
    database: process.env.DB_NAME || 'cepco_mc2',
    user: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
  },

  // Chicago Electric Piano Company is, well, in Chicago — used wherever
  // "today" needs to mean the shop's calendar day rather than the
  // container's (typically UTC) default.
  shopTimezone: process.env.SHOP_TZ || 'America/Chicago',

  jwtSecret: process.env.JWT_SECRET || 'dev-only-insecure-secret',
  // Long-lived on purpose: internal tool on a private domain, techs shouldn't
  // have to re-login on the shop floor. Overridable via JWT_TTL_SECONDS.
  jwtTtlSeconds: int(process.env.JWT_TTL_SECONDS, 60 * 60 * 24 * 365 * 2),

  storage: {
    driver: (process.env.STORAGE_DRIVER || 'local').toLowerCase(),
    localDir: process.env.STORAGE_LOCAL_DIR || '/data/uploads',
    publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
    gcs: {
      bucket: process.env.GCS_BUCKET_NAME || '',
      projectId: process.env.GCS_PROJECT_ID || '',
      serviceAccountKey: process.env.GCS_SERVICE_ACCOUNT_KEY || '',
      signedUrlTtlSeconds: int(process.env.GCS_SIGNED_URL_TTL_SECONDS, 15 * 60),
    },
    maxUploadBytes: int(process.env.MAX_UPLOAD_BYTES, 25 * 1024 * 1024),
    allowedMimeTypes: [
      'image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif',
    ],
  },

  seedAdmin: {
    email: process.env.SEED_ADMIN_EMAIL || '',
    password: process.env.SEED_ADMIN_PASSWORD || '',
  },

  // Purchase-receipt email via Resend (the only transactional email that
  // isn't a customer quote or progress update). Both unset
  // by default — see backend/src/mailer.js for what happens then.
  resend: {
    apiKey: process.env.RESEND_API_KEY || '',
    fromEmail: process.env.RESEND_FROM_EMAIL || '',
  },

  // The frontend's own public URL, e.g. https://mc2.cepco.shop — used only
  // to build the customer-facing confirm/decline link embedded in a quote
  // email (routes/quotes.js's POST /:id/send). Unset by default like the
  // Resend keys above; that route refuses to send rather than mail out a
  // broken link.
  appBaseUrl: (process.env.APP_BASE_URL || '').replace(/\/$/, ''),

  // Shopify order intake. The app is a Dev Dashboard
  // app, so its client secret is what signs webhooks declared in the app's
  // own config -- webhookSecret falls back to it, and SHOPIFY_WEBHOOK_SECRET
  // is only needed if the two ever differ. Order processing now *does* call
  // back out to Shopify (product tags, services/shopifyOrders.js): with
  // shopDomain + clientId + clientSecret set, an Admin API token is fetched
  // with the client credentials grant and refreshed as needed; a static
  // SHOPIFY_ADMIN_API_TOKEN, if set, is used instead.
  shopify: {
    clientId: process.env.SHOPIFY_CLIENT_ID || '',
    clientSecret: process.env.SHOPIFY_CLIENT_SECRET || '',
    webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET || '',
    adminApiToken: process.env.SHOPIFY_ADMIN_API_TOKEN || '',
    shopDomain: process.env.SHOPIFY_SHOP_DOMAIN || '',
    apiVersion: process.env.SHOPIFY_API_VERSION || '2026-07',
    // The blog MC2 writes to (More -> Blog): the Workshop Blog, /blogs/news.
    blogHandle: process.env.SHOPIFY_BLOG_HANDLE || 'news',
  },

  // Two-way customer-contact sync (backend/src/xero.js,
  // services/xeroSync.js) via a Xero Custom Connection — single-org,
  // client_credentials, no per-user OAuth consent screen. Both unset by
  // default, same "the feature refuses to run rather than fail confusingly
  // half-configured" posture as resend/shopify above.
  xero: {
    clientId: process.env.XERO_CLIENT_ID || '',
    clientSecret: process.env.XERO_CLIENT_SECRET || '',
    // The org's short code — the '!xxxxx' segment in any go.xero.com/app/
    // URL. Only used to build "open this contact in Xero" links (the
    // ticket page's Xero contact button); read from config rather than
    // the API because GET /Organisation needs a settings scope this
    // contacts-only connection deliberately doesn't have. Optional:
    // without it the link uses Xero's org-less contact URL.
    shortCode: process.env.XERO_SHORT_CODE || '',
  },

  // Will's dry-dock personal API (services/drydock.js) -- text generation
  // on his own machines, used for the Instagram catch-up's duplicate check
  // (More -> Blog -> From Instagram). Both unset by default; the button
  // says dry-dock isn't connected rather than failing.
  drydock: {
    baseUrl: (process.env.DRYDOCK_BASE_URL || '').replace(/\/$/, ''),
    apiKey: process.env.DRYDOCK_API_KEY || '',
    // Where the duplicate check runs. 'deep' = Pilot's Thoughtful mode (the
    // big model, set on dry-dock's Pilot settings page); needs a dry-dock
    // that takes `mode` on /api/v1/generate. A pool/model pin wins over it.
    // The Instagram duplicate check's dry-dock read is off unless this is
    // 'on' (Dec 2026): the photo check (services/photoMatch.js) does that
    // job better. The code stays for when a better model is worth a try.
    judgeEnabled: process.env.INSTAGRAM_DRYDOCK_JUDGE === 'on',
    judgeMode: process.env.DRYDOCK_JUDGE_MODE === undefined ? 'deep' : process.env.DRYDOCK_JUDGE_MODE,
    judgePool: process.env.DRYDOCK_JUDGE_POOL || '',
    judgeModel: process.env.DRYDOCK_JUDGE_MODEL || '',
  },
};

if (config.env === 'production' && config.jwtSecret === 'dev-only-insecure-secret') {
  // Fail loudly rather than silently signing tokens with a public secret.
  throw new Error('JWT_SECRET must be set in production');
}

module.exports = config;
