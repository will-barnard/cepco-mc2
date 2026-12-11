-- ===========================================================================
-- Friday Lunch: "requests" renamed to "comments" (Dec 2026).
--
-- Same feature as migrations 097-098 -- one short, anonymous note per person
-- made as the first step of suggesting, NULL text = "no comments" -- just
-- called comments everywhere now: UI, emails, API (/lunch/rounds/:id/comment,
-- /lunch/rounds/:id/comments/:commentId), and here. Pure renames; no data
-- changes. The constraint, index and sequence names that Postgres generated
-- from the old table name are renamed too, so nothing reads "request" in a
-- schema dump.
--
-- The legacy 'requesting' value in lunch_rounds_phase_check is left alone:
-- nothing has set it since migration 098, and it only stays in the CHECK so
-- old rows can never fail it.
-- ===========================================================================

ALTER TABLE lunch_requests RENAME TO lunch_comments;
ALTER TABLE lunch_comments RENAME COLUMN request_text TO comment_text;

ALTER TABLE lunch_comments RENAME CONSTRAINT lunch_requests_pkey TO lunch_comments_pkey;
ALTER TABLE lunch_comments RENAME CONSTRAINT lunch_requests_round_id_employee_id_key TO lunch_comments_round_id_employee_id_key;
ALTER TABLE lunch_comments RENAME CONSTRAINT lunch_requests_round_id_fkey TO lunch_comments_round_id_fkey;
ALTER TABLE lunch_comments RENAME CONSTRAINT lunch_requests_employee_id_fkey TO lunch_comments_employee_id_fkey;
ALTER TABLE lunch_comments RENAME CONSTRAINT lunch_requests_request_text_check TO lunch_comments_comment_text_check;
ALTER SEQUENCE lunch_requests_id_seq RENAME TO lunch_comments_id_seq;
