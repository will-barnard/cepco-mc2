-- Instagram duplicate check, stricter (Dec 2026). The first version
-- (migration 108) flagged pairs on shared wording -- and the shop's posts all
-- share wording: walnut cases, plexi lids, Stage 73s. It also let a small
-- model call "same" with nothing to show for it. Now (services/
-- instagramMatch.js, services/instagramJudge.js):
--
--   anchors        what identifies the instrument on both sides (same MC2
--                  instrument, same serial, same nickname/owner). A pair with
--                  none can only ever be "maybe".
--   conflicts      what argues against it (different years mentioned)
--   evidence       the identifiers dry-dock pointed to that MC2 confirmed are
--                  really in both texts
--   judge_version  which version of the dry-dock check gave the verdict
--
-- Every match and verdict from the first version that no person has ruled
-- on is dropped; the server re-scores waiting posts at startup
-- (instagram_posts.dup_version behind the current rules). A person's
-- "not the same" stays.

ALTER TABLE instagram_duplicate_candidates
  ADD COLUMN anchors       TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN conflicts     TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN evidence      TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN judge_version INTEGER;

ALTER TABLE instagram_posts ADD COLUMN dup_version INTEGER NOT NULL DEFAULT 0;

DELETE FROM instagram_duplicate_candidates WHERE NOT dismissed;
