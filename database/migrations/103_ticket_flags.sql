-- ===========================================================================
-- Ticket flags as a settings list (Dec 2026).
--
-- Lite (tickets.fast_track, migration 063) and Custom Shop
-- (tickets.custom_shop, 070) were hardcoded boolean columns, each with its
-- own checkbox, Queue quick filter and tag. The shop wants to add flags of
-- its own -- Follow Up first, for working through old imported
-- reservations -- and retire them when they're done with, without a deploy
-- each time. Neither flag drives any behaviour beyond the tag and the
-- filter, so they become plain settings values like categories/statuses:
--
-- - settings category 'ticket_flag': label, order, retired, meta.color
--   (a STATUS_COLORS name, for the tag). Retiring hides a flag everywhere
--   -- checkbox, filter, tag -- but tickets keep it, so restoring brings it
--   all back. Deleting is refused while any ticket carries it.
-- - tickets.flags: the keys a ticket carries. A key array rather than a
--   join table: it's a handful of short keys per ticket, filtered with @>
--   (GIN-indexed) and returned with the ticket row as-is.
-- - The two old columns are folded into flags and dropped, so there's one
--   source of truth. (Follow Up was briefly a third boolean column in an
--   unreleased draft of this migration; it never shipped.)
-- ===========================================================================

INSERT INTO settings (category, key, label, sort_order, meta) VALUES
  ('ticket_flag', 'lite',        'Lite',        10, '{"color": "orange"}'::jsonb),
  ('ticket_flag', 'custom_shop', 'Custom Shop', 20, '{"color": "blue"}'::jsonb),
  ('ticket_flag', 'follow_up',   'Follow Up',   30, '{"color": "violet"}'::jsonb)
ON CONFLICT (category, key) DO NOTHING;

ALTER TABLE tickets ADD COLUMN flags TEXT[] NOT NULL DEFAULT '{}';

UPDATE tickets
   SET flags = array_remove(ARRAY[
         CASE WHEN fast_track THEN 'lite' END,
         CASE WHEN custom_shop THEN 'custom_shop' END
       ], NULL)
 WHERE fast_track OR custom_shop;

CREATE INDEX tickets_flags_idx ON tickets USING GIN (flags);

ALTER TABLE tickets DROP COLUMN fast_track, DROP COLUMN custom_shop;
