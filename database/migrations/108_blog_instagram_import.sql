-- Instagram catch-up (Dec 2026): turn the shop's old Instagram posts into
-- Workshop Blog drafts (More -> Blog -> From Instagram).
--
-- Source is Instagram's "Export your information" zip (JSON format), not
-- the API: it has every caption, the post date and the original media, with
-- no app or token to keep alive. An export can arrive in several parts and
-- the JSON and the media can be in different parts, so posts and files are
-- kept separately and joined by the file's path inside the export (`uri`).
-- The export has no post id or link, so a post is keyed by its first file.
--
--   instagram_imports     one row per uploaded zip (processing runs in the
--                         background; the page polls this)
--   instagram_files       every post/reel file from the export, in MC2
--                         storage until it's drafted
--   instagram_posts       one per Instagram post: caption, date, its files,
--                         MC2's guesses (title, instrument, tags) and where
--                         it is in the catch-up (new -> queued -> drafted,
--                         or skipped)
--   instagram_duplicate_candidates
--                         existing blog posts that may already cover it:
--                         MC2's own text/date/instrument score, then
--                         optionally dry-dock's verdict, then a person's
--                         call (dismissed = "not the same")

-- Migrated posts' text (sync now keeps it) so they can be compared.
ALTER TABLE blog_posts
  ADD COLUMN body_plain    TEXT,
  -- The date a draft goes on the site with unless someone picks another:
  -- an Instagram draft is dated when it was on Instagram, not when it's
  -- published.
  ADD COLUMN dated_as_of   TIMESTAMPTZ,
  -- The Instagram post had video MC2 didn't bring over: someone should
  -- look at it (add a YouTube link, or say it's not needed).
  ADD COLUMN video_pending BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX blog_posts_video_pending_idx ON blog_posts (video_pending) WHERE video_pending;

ALTER TABLE blog_post_photos DROP CONSTRAINT blog_post_photos_source_kind_check;
ALTER TABLE blog_post_photos ADD CONSTRAINT blog_post_photos_source_kind_check
  CHECK (source_kind IN ('upload', 'instrument_photo', 'ticket_photo', 'instagram'));

CREATE TABLE instagram_imports (
    id            SERIAL PRIMARY KEY,
    file_name     TEXT,
    status        TEXT NOT NULL DEFAULT 'processing'
                  CHECK (status IN ('processing', 'done', 'error')),
    posts_found   INTEGER NOT NULL DEFAULT 0,
    posts_new     INTEGER NOT NULL DEFAULT 0,
    files_stored  INTEGER NOT NULL DEFAULT 0,
    error         TEXT,
    created_by    INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at   TIMESTAMPTZ
);

CREATE TABLE instagram_files (
    id            SERIAL PRIMARY KEY,
    uri           TEXT NOT NULL UNIQUE,      -- 'media/posts/202301/1234_n.jpg'
    kind          TEXT NOT NULL CHECK (kind IN ('image', 'video')),
    storage_key   TEXT NOT NULL,
    driver        TEXT NOT NULL,
    content_type  TEXT,
    bytes         BIGINT,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE instagram_posts (
    id                       SERIAL PRIMARY KEY,
    source_key               TEXT NOT NULL UNIQUE,   -- its first file's uri
    kind                     TEXT NOT NULL DEFAULT 'post' CHECK (kind IN ('post', 'reel')),
    caption                  TEXT,
    posted_at                TIMESTAMPTZ NOT NULL,
    media                    JSONB NOT NULL DEFAULT '[]',  -- [{ uri, kind }] in order
    image_count              INTEGER NOT NULL DEFAULT 0,
    video_count              INTEGER NOT NULL DEFAULT 0,
    status                   TEXT NOT NULL DEFAULT 'new'
                             CHECK (status IN ('new', 'queued', 'working', 'drafted', 'skipped', 'error')),
    status_error             TEXT,
    skip_reason              TEXT,               -- 'already_blogged' | 'not_needed'
    blog_post_id             INTEGER REFERENCES blog_posts(id) ON DELETE SET NULL,
    -- Queued drafts: rows with the same group become one post.
    draft_group              TEXT,
    draft_options            JSONB,
    queued_at                TIMESTAMPTZ,
    queued_by                INTEGER REFERENCES employees(id) ON DELETE SET NULL,
    -- MC2's guesses, editable before drafting.
    suggested_title          TEXT,
    suggested_instrument_id  INTEGER REFERENCES instruments(id) ON DELETE SET NULL,
    suggested_tags           TEXT[] NOT NULL DEFAULT '{}',
    matched_at               TIMESTAMPTZ,
    import_id                INTEGER REFERENCES instagram_imports(id) ON DELETE SET NULL,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX instagram_posts_status_idx ON instagram_posts (status, posted_at DESC);
CREATE INDEX instagram_posts_blog_post_idx ON instagram_posts (blog_post_id) WHERE blog_post_id IS NOT NULL;

CREATE TABLE instagram_duplicate_candidates (
    instagram_post_id  INTEGER NOT NULL REFERENCES instagram_posts(id) ON DELETE CASCADE,
    blog_post_id       INTEGER NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
    score              REAL NOT NULL,
    reasons            TEXT[] NOT NULL DEFAULT '{}',
    verdict            TEXT CHECK (verdict IN ('same', 'different', 'unsure')),
    verdict_reason     TEXT,
    verdict_worker     TEXT,
    judged_at          TIMESTAMPTZ,
    dismissed          BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (instagram_post_id, blog_post_id)
);
CREATE INDEX instagram_dup_unjudged_idx ON instagram_duplicate_candidates (score DESC)
  WHERE verdict IS NULL AND NOT dismissed;
