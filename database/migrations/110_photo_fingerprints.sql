-- Photo check for the Instagram catch-up (Dec 2026).
--
-- The text duplicate check (migration 109) and dry-dock's read of it can't
-- tell two walnut Stage 73s apart. A reused PHOTO can: the shop often posts
-- the same shots to Instagram and the blog. services/photoHash.js
-- fingerprints each photo once; services/photoMatch.js compares.
--
--   photo_fingerprints  one row per photo, whatever it belongs to:
--                         instagram_file    instagram_files.id
--                         blog_image        the image URL (query string dropped)
--                         instrument_photo  instrument_photos.id
--                       hashes: [{ v, d, p }] -- 'full', plus Instagram-shaped
--                       crops for blog / inventory photos. thumb: a ~7 KB
--                       greyscale copy for the close look. A photo that
--                       couldn't be read keeps its error (retried after a day).
--   blog_posts.body_image_urls      images inside a post's body, pulled at
--                                   blog sync (the migrated WordPress posts
--                                   only have their photos there)
--   instagram_duplicate_candidates.photo_pairs
--                                   [{ file_id, url, score }] the matching
--                                   Instagram / blog photos, to show side by side
--   instagram_posts.photo_instrument  { instrument_id, photo_id, file_id, score,
--                                       dismissed } -- an Instagram photo that is
--                                   one of a piece's inventory photos

CREATE TABLE photo_fingerprints (
    source_kind  TEXT NOT NULL CHECK (source_kind IN ('instagram_file', 'blog_image', 'instrument_photo')),
    source_ref   TEXT NOT NULL,
    hashes       JSONB,
    thumb        BYTEA,
    error        TEXT,
    hashed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source_kind, source_ref)
);

ALTER TABLE blog_posts ADD COLUMN body_image_urls TEXT[] NOT NULL DEFAULT '{}';

ALTER TABLE instagram_duplicate_candidates ADD COLUMN photo_pairs JSONB NOT NULL DEFAULT '[]';

ALTER TABLE instagram_posts ADD COLUMN photo_instrument JSONB;
