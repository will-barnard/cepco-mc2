-- ===========================================================================
-- Vendor categories (Dec 2026).
--
-- Parts / Supplies had one box per vendor, which got crowded -- the shop
-- wants e.g. every custom-shop fabricator under one "Custom Shop
-- Fabricators" box, with Peterson Plastics etc. as subheadings inside it
-- (the old sheet already lumped things this way: "Fabricators + Paint",
-- "Hardware/McMaster").
--
-- - vendor_categories: the boxes. No `active` flag on purpose -- a category
--   is emptied by merging it into another (routes/parts.js), and deleted
--   once empty; hiding one with vendors still in it had no sensible meaning.
-- - vendors.category_id: a vendor sits in at most one category. NULL keeps
--   it as its own box, exactly as before, so nothing on the board moves
--   until someone files a vendor.
-- - parts_orders.category_id: only for "vendor TBD" orders -- filed under a
--   category with no vendor picked yet. An order with a vendor gets its
--   category *through* the vendor, never stored on the order, so moving a
--   vendor to another category carries all its orders along. The CHECK
--   enforces that: category_id only when there's neither a vendor nor an
--   "Other…" name ("Other…" stays top-level, migration 025).
-- ===========================================================================

CREATE TABLE vendor_categories (
    id          SERIAL PRIMARY KEY,
    name        TEXT NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX vendor_categories_name_uq ON vendor_categories (lower(name));

ALTER TABLE vendors
    ADD COLUMN category_id INTEGER REFERENCES vendor_categories(id) ON DELETE SET NULL;
CREATE INDEX vendors_category_idx ON vendors (category_id);

ALTER TABLE parts_orders
    ADD COLUMN category_id INTEGER REFERENCES vendor_categories(id) ON DELETE SET NULL,
    ADD CONSTRAINT parts_orders_category_only_when_vendor_tbd
        CHECK (category_id IS NULL OR (vendor_id IS NULL AND vendor_other IS NULL));
CREATE INDEX parts_orders_category_idx ON parts_orders (category_id);
