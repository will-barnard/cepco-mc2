-- ===========================================================================
-- Shopify order intake: archive an order's tickets when it's fulfilled
-- (Dec 2026).
--
-- Same shape as cancelled / cancel_handled_at (migration 093): `fulfilled`
-- only ever turns on, set by an orders/fulfilled delivery (or any order
-- payload whose fulfillment_status is 'fulfilled'); fulfill_handled_at is
-- stamped once the order's intake tickets have been archived -- or once
-- it's been decided not to, with "Archive tickets when fulfilled" off in
-- Settings -> Shopify -- so the sweep never picks the row up again.
--
-- Only tickets the intake itself created are archived. A restoration ticket
-- set up from the order (migration 100) is a months-long job that just
-- happens to be linked to the sale, so it's left alone -- see
-- services/shopifyOrders.js's archiveFulfilledTickets.
--
-- No backfill: orders already fulfilled before this deploy keep their
-- tickets as they are.
-- ===========================================================================

ALTER TABLE shopify_orders ADD COLUMN fulfilled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE shopify_orders ADD COLUMN fulfill_handled_at TIMESTAMPTZ;
