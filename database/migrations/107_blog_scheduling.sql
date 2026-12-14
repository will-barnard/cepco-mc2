-- Scheduled blog posts (Dec 2026). A draft (migration 106: a post made in
-- MC2 with no Shopify article yet) can be given a time to go on the site.
-- MC2 publishes it itself at that time (services/blogScheduler.js, a
-- once-a-minute check) rather than handing Shopify a future publish date,
-- so the post stays a normal, editable draft until the moment it goes out
-- and whatever it says then is what's published.
--
--   scheduled_for    when to publish; NULL = not scheduled
--   scheduled_by     who scheduled it -- told by email if it can't go out
--   schedule_error   why the last scheduled publish didn't happen (cleared
--                    by rescheduling or publishing by hand)

ALTER TABLE blog_posts
  ADD COLUMN scheduled_for  TIMESTAMPTZ,
  ADD COLUMN scheduled_by   INTEGER REFERENCES employees(id) ON DELETE SET NULL,
  ADD COLUMN schedule_error TEXT;

CREATE INDEX blog_posts_scheduled_idx ON blog_posts (scheduled_for) WHERE scheduled_for IS NOT NULL;
