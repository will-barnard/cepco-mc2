/**
 * Shared bits for anything that files a parts order: the vendor picker's
 * value format and the vendor/category lists behind it.
 *
 * An order is filed one of three ways (routes/parts.js readVendor): under a
 * vendor, under a free-text "Other…" name (migration 025), or under a vendor
 * category with the vendor still TBD (migration 102). The picker encodes
 * that as one string:
 *   'v:<vendor id>'  'c:<category id>'  'other'  ''  (none)
 */
import api from './api';

export const OTHER = 'other';

// The lists are fetched by every picker on a page (a board can have several
// open at once), so they're shared for a minute. Settings calls
// invalidateVendorLists() after any change so its edits show up at once.
const TTL_MS = 60_000;
let cache = null;
let cachedAt = 0;

export function loadVendorLists() {
  if (!cache || Date.now() - cachedAt > TTL_MS) {
    cachedAt = Date.now();
    cache = Promise.all([api.get('/parts/vendors'), api.get('/parts/vendor-categories')])
      .then(([vendors, categories]) => ({ vendors, categories }))
      .catch((err) => { cache = null; throw err; });
  }
  return cache;
}

export function invalidateVendorLists() {
  cache = null;
}

// An order row (GET /parts) -> picker value. category_id here is the
// order's own column, set only on vendor-TBD rows.
export function pickerValue(o) {
  if (o.vendor_id) return `v:${o.vendor_id}`;
  if (o.vendor_other) return OTHER;
  if (o.category_id) return `c:${o.category_id}`;
  return '';
}

// Picker value -> the API's vendor_id / vendor_other / category_id trio
// (always all three, so switching kinds clears the old one). Also accepts
// the pre-category values a saved New Ticket draft may still hold: a bare
// vendor id and '__other__'.
export function sourcePayload(value, otherText) {
  const out = { vendor_id: null, vendor_other: null, category_id: null };
  const v = value == null ? '' : String(value);
  if (v === OTHER || v === '__other__') out.vendor_other = (otherText || '').trim() || null;
  else if (v.startsWith('v:')) out.vendor_id = Number(v.slice(2));
  else if (v.startsWith('c:')) out.category_id = Number(v.slice(2));
  else if (/^\d+$/.test(v)) out.vendor_id = Number(v);
  return out;
}

export const isOther = (value) => value === OTHER || value === '__other__';

// "Custom Shop Fabricators → Peterson Plastics", "… — vendor TBD", or just
// the vendor / "Other…" name. Null when the order isn't filed anywhere.
export function sourceLabel(o) {
  if (o.vendor_id && o.category_name) return `${o.category_name} → ${o.vendor_name}`;
  if (o.vendor_id || o.vendor_other) return o.vendor_name;
  if (o.category_name) return `${o.category_name} — vendor TBD`;
  return null;
}
