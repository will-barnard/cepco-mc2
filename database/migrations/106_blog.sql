-- Blog (Dec 2026): write CEPCo's Workshop Blog posts from MC2 (More -> Blog,
-- admins only).
--
-- Shopify stays where posts live and are published (the "news" blog, 172
-- posts migrated from WordPress). MC2 mirrors every post so the list,
-- tags and "Needs copy" work without asking Shopify each time, and keeps
-- the parts it builds its own posts from:
--
--   managed = TRUE   made in MC2. Its Shopify body is rebuilt from
--                    body_text + photos + video_url + closing_line on every
--                    save, so it's only ever edited here.
--   managed = FALSE  a migrated/hand-made post. MC2 edits its title, tags,
--                    visibility and instrument link -- never its body (the
--                    old WordPress HTML stays exactly as it is).
--
-- needs_copy is MC2-only on purpose: a "needs copy" tag would show on the
-- public blog. Photos are uploaded to Shopify Files (blog_post_photos keeps
-- which file, in what order, and where it came from in MC2).

CREATE TABLE blog_posts (
    id                  SERIAL PRIMARY KEY,
    shopify_article_id  TEXT UNIQUE,          -- gid://shopify/Article/...
    title               TEXT NOT NULL,
    handle              TEXT,
    tags                TEXT[] NOT NULL DEFAULT '{}',
    author_name         TEXT,
    is_published        BOOLEAN NOT NULL DEFAULT FALSE,
    published_at        TIMESTAMPTZ,
    featured_image_url  TEXT,
    managed             BOOLEAN NOT NULL DEFAULT FALSE,
    body_text           TEXT,
    video_url           TEXT,
    closing_line        TEXT,
    summary             TEXT,
    needs_copy          BOOLEAN NOT NULL DEFAULT FALSE,
    instrument_id       INTEGER REFERENCES instruments(id) ON DELETE SET NULL,
    created_by          INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    shopify_updated_at  TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX blog_posts_published_idx ON blog_posts (published_at DESC NULLS FIRST, id DESC);
CREATE INDEX blog_posts_needs_copy_idx ON blog_posts (needs_copy) WHERE needs_copy;
CREATE INDEX blog_posts_instrument_idx ON blog_posts (instrument_id) WHERE instrument_id IS NOT NULL;

CREATE TABLE blog_post_photos (
    id               SERIAL PRIMARY KEY,
    post_id          INTEGER NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
    shopify_file_id  TEXT,
    url              TEXT NOT NULL,           -- Shopify CDN url
    alt              TEXT,
    sort_order       INTEGER NOT NULL DEFAULT 0,
    is_featured      BOOLEAN NOT NULL DEFAULT FALSE,
    -- Where it came from: dropped straight in, or picked from MC2
    -- (an instrument photo set / a ticket photo).
    source_kind      TEXT NOT NULL DEFAULT 'upload'
                     CHECK (source_kind IN ('upload', 'instrument_photo', 'ticket_photo')),
    source_id        INTEGER,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX blog_post_photos_post_idx ON blog_post_photos (post_id, sort_order);

-- One row: which Shopify blog, its tag list, and when MC2 last pulled it.
CREATE TABLE blog_sync_state (
    id               INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    shopify_blog_id  TEXT,
    blog_title       TEXT,
    blog_handle      TEXT,
    tags             TEXT[] NOT NULL DEFAULT '{}',
    synced_at        TIMESTAMPTZ
);
INSERT INTO blog_sync_state (id) VALUES (1);
