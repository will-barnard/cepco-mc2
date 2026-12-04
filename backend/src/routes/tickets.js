'use strict';

const express = require('express');
const { query, withTransaction } = require('../db');
const { requireAuth } = require('../middleware/auth');
const { asyncHandler, badRequest, notFound, conflict } = require('../middleware/errors');
const settings = require('../services/settings');
const config = require('../config');
const { createShipment } = require('./shipments');
const { FAMILIES, FAMILY_LABELS } = require('./instruments');
const { insertNote, pushPendingNotes } = require('../services/ticketNotes');
// Lazy: services/consignmentPayouts.js creates tickets through this file.
const consignmentPayouts = () => require('../services/consignmentPayouts');

const router = express.Router();
router.use(requireAuth);

// A ticket with no priority picker of its own — same reasoning as
// routes/purchases.js's and routes/shopifyWebhooks.js's own defaults:
// shipping jobs are usually quick, and anyone can re-triage from the queue
// if a particular one (crating, international) turns out to need more time.
// These are *preferred* keys, not guaranteed ones — Settings can retire
// either at any time (N4a), so both go through settings.defaultKeyPreferring()
// below rather than being handed straight to resolveActive().
//
// N4b retired the old 'daily_todo' priority tier in favor of three
// urgency-based ones — 'low_priority' is its closest successor (routine,
// no rush). N2b retired the dedicated 'shipping' *category* entirely
// (these tickets are now identified by is_shipping below instead — see
// migration 028's header comment for why that key wasn't just a harmless
// duplicate of 'orders_shipping'), so new shipping sub-tickets land in the
// real "Orders & Shipping" category now.
const PREFERRED_SHIPPING_PRIORITY_KEY = 'low_priority';
const PREFERRED_SHIPPING_CATEGORY_KEY = 'orders_shipping';
// Migration 062's Orders & Shipping sub-categories, used by the two
// automatic creation paths (this file's "Ship this instrument", and the
// Shopify webhook).
const SHIPPING_SUBCATEGORY_KEY = 'order_shipping';
const SHOPIFY_SUBCATEGORY_KEY = 'order_shopify';

/** `key` if it's an active sub-category of `categoryKey`, else null -- so
 * an automatic path degrades to "no sub-category" rather than failing if
 * an admin retires or re-parents it. */
async function activeSubcategoryKey(categoryKey, key) {
  const { rows } = await query(
    `SELECT key FROM settings
      WHERE category = 'ticket_category' AND key = $1 AND retired = FALSE
        AND meta->>'parent_key' = $2`,
    [key, categoryKey],
  );
  return rows[0] ? rows[0].key : null;
}

// Queue sections (migration 065). Statuses sharing a meta.queue_group
// (Reservation + Not Started, by default) are one section of the queue:
// it sorts where its highest-sort_order member would, carries that
// member's label/color, and is ordered by the position columns across all
// of its statuses. An ungrouped status is a section of its own, keyed by
// its status key, so everything below behaves exactly as before for it.
// `sec` is the section's lead status (see the LATERAL join in
// TICKET_SELECT); null for an ungrouped status.
const QUEUE_GROUP_OF = (alias) => `NULLIF(lower(btrim(${alias}.meta->>'queue_group')), '')`;
const SECTION_KEY = `CASE WHEN sec.key IS NULL THEN t.status_key ELSE 'group:' || ${QUEUE_GROUP_OF('st')} END`;
const SECTION_RANK = 'COALESCE(sec.sort_order, st.sort_order)';

const TICKET_SELECT = `
  SELECT t.*,
         src.title AS source_ticket_title,
         c.name    AS customer_name,
         c.email   AS customer_email,
         c.phone   AS customer_phone,
         c.address AS customer_address,
         c.xero_contact_id AS customer_xero_contact_id,
         i.family AS instrument_family,
         i.model  AS instrument_model,
         -- Shop-held (inventory or consignment) instrument — the queue shows
         -- "CEPCo inventory" in place of a customer name for these.
         (i.ownership <> 'customer') AS instrument_in_inventory,
         contact.name AS shop_contact_name,
         cat.label  AS category_label,
         st.label   AS status_label,
         ${SECTION_KEY} AS queue_section,
         COALESCE(sec.key, t.status_key) AS queue_section_status_key,
         COALESCE(sec.label, st.label)   AS queue_section_label,
         pr.label   AS priority_label,
         tl.label   AS tech_level_label,
         COALESCE(h.actual_hours, 0)  AS actual_hours,
         e.estimated_hours,
         e.confidence AS estimate_confidence,
         COALESCE(a.attachment_count, 0) AS attachment_count,
         COALESCE(techs.technicians, '[]'::json) AS technicians,
         ip.id AS purchase_id, ip.seller_name, ip.seller_email, ip.seller_phone,
         ip.seller_address, ip.price AS purchase_price, ip.purchase_date,
         ip.notes AS purchase_notes, ip.receipt_sent_at,
         -- Migration 069: 'inbound' / 'outbound' for a shipping ticket (read off
         -- its shipment record), NULL for everything else — lets the Queue and
         -- ticket lists tag the direction without loading shipments.
         (SELECT sd.direction FROM shipments sd
           WHERE sd.ticket_id = t.id ORDER BY sd.created_at, sd.id LIMIT 1) AS shipping_direction
    FROM tickets t
    LEFT JOIN customers   c   ON c.id = t.customer_id
    LEFT JOIN instruments i   ON i.id = t.instrument_id
    LEFT JOIN employees   contact ON contact.id = t.shop_contact_id
    LEFT JOIN settings cat ON cat.category = 'ticket_category' AND cat.key = t.category_key
    LEFT JOIN settings st  ON st.category  = 'ticket_status'   AND st.key  = t.status_key
    LEFT JOIN LATERAL (
      -- Lead status of this ticket's queue section: the highest sort_order
      -- member, preferring live statuses (migration 065).
      SELECT g.key, g.label, g.sort_order
        FROM settings g
       WHERE g.category = 'ticket_status'
         AND ${QUEUE_GROUP_OF('g')} = ${QUEUE_GROUP_OF('st')}
       ORDER BY g.retired, g.sort_order DESC, g.id
       LIMIT 1
    ) sec ON TRUE
    LEFT JOIN settings pr  ON pr.category  = 'priority_tier'   AND pr.key  = t.priority_key
    LEFT JOIN settings tl  ON tl.category  = 'tech_level'      AND tl.key  = t.tech_level_key
    LEFT JOIN LATERAL (
      SELECT sum(hours) AS actual_hours FROM hours_log WHERE ticket_id = t.id
    ) h ON TRUE
    LEFT JOIN LATERAL (
      SELECT estimated_hours + additional_hours AS estimated_hours, confidence
        FROM estimates WHERE ticket_id = t.id ORDER BY created_at DESC LIMIT 1
    ) e ON TRUE
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS attachment_count FROM ticket_attachments WHERE ticket_id = t.id
    ) a ON TRUE
    LEFT JOIN LATERAL (
      -- Zero or more assigned techs (migration 013), each with their own
      -- position in *their* queue — never a single "the" assignee anymore.
      SELECT json_agg(
               json_build_object('id', e2.id, 'name', e2.name, 'queue_position', tt.queue_position)
               ORDER BY tt.queue_position NULLS LAST, e2.name
             ) AS technicians
        FROM ticket_technicians tt
        JOIN employees e2 ON e2.id = tt.employee_id
       WHERE tt.ticket_id = t.id
    ) techs ON TRUE
    LEFT JOIN instrument_purchases ip ON ip.ticket_id = t.id
    LEFT JOIN tickets src ON src.id = t.source_ticket_id
`;

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------
router.get('/', asyncHandler(async (req, res) => {
  const clauses = [];
  const params = [];
  const push = (sql, value) => { params.push(value); clauses.push(sql.replace('?', `$${params.length}`)); };
  // `status`/`priority` accept a single key ('qc') or a comma-separated
  // list ('qc,in_progress') -- same ANY($n) shape as hide_status below,
  // just an inclusion filter instead of an exclusion one. A single value
  // still goes through ANY() with a one-element array, so this is a
  // superset of the old exact-match behavior, not a breaking change for
  // any existing caller. Added for DashboardView.vue's "In-Progress
  // Tickets" card (qc + in_progress in one query) and "Assigned to me"'s
  // show-all toggle (same two statuses, technician-scoped).
  const pushAny = (column, raw) => {
    const values = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
    if (!values.length) return;
    params.push(values);
    clauses.push(`${column} = ANY($${params.length})`);
  };

  if (req.query.category) push('t.category_key = ?', req.query.category);
  if (req.query.status) pushAny('t.status_key', req.query.status);
  if (req.query.priority) pushAny('t.priority_key', req.query.priority);
  if (req.query.customer_id) push('t.customer_id = ?', req.query.customer_id);
  if (req.query.instrument_family) push('i.family = ?', req.query.instrument_family);

  // Tickets page's "Hide statuses" dropdown (TicketsView.vue) — a comma-
  // separated list of status keys to exclude, independent of (and
  // combinable with, however little sense that combination makes) the
  // single-status filter above. Distinct from `status` because that one
  // means "show only this one status" while this means "show everything
  // except these" — two different shapes of question, so one query param
  // apiece rather than overloading `status` with a hide/show sense.
  if (req.query.hide_status) {
    const hidden = String(req.query.hide_status).split(',').map((s) => s.trim()).filter(Boolean);
    if (hidden.length) {
      params.push(hidden);
      clauses.push(`NOT (t.status_key = ANY($${params.length}))`);
    }
  }

  // A ticket can carry more than one tech now (migration 013) — this filter
  // means "this tech is among the ones assigned," not "the" tech.
  // technicianParamIdx tracks which $N holds the id, so the ORDER BY below
  // can reuse it for the tech-queue join without pushing the value twice.
  let technicianParamIdx = null;
  if (req.query.technician_id) {
    if (req.query.technician_id === 'unassigned') {
      clauses.push('NOT EXISTS (SELECT 1 FROM ticket_technicians tt WHERE tt.ticket_id = t.id)');
    } else {
      params.push(req.query.technician_id);
      technicianParamIdx = params.length;
      clauses.push(`EXISTS (
        SELECT 1 FROM ticket_technicians tt
         WHERE tt.ticket_id = t.id AND tt.employee_id = $${technicianParamIdx}
      )`);
    }
  }
  if (req.query.inventory === 'true') clauses.push("i.ownership <> 'customer'");
  // Queue page's flag quick filters (migration 103): ?flags=lite,follow_up
  // keeps tickets carrying *every* listed flag. Only the "has it" side is a
  // filter — there's no "show me the ones without" view.
  if (req.query.flags) {
    const keys = String(req.query.flags).split(',').map((k) => k.trim()).filter(Boolean);
    if (keys.length) {
      params.push(keys);
      clauses.push(`t.flags @> $${params.length}::text[]`);
    }
  }
  if (req.query.q) {
    params.push(`%${req.query.q}%`);
    // Published notes (migration 061) are searched alongside the old
    // tickets.notes column, which still holds pre-migration text.
    clauses.push(`(t.title ILIKE $${params.length} OR t.notes ILIKE $${params.length}
                   OR c.name ILIKE $${params.length} OR i.model ILIKE $${params.length}
                   OR EXISTS (SELECT 1 FROM ticket_notes tn
                               WHERE tn.ticket_id = t.id AND tn.body ILIKE $${params.length}))`);
  }

  // Archived tickets are hidden unless asked for.
  clauses.push(req.query.archived === 'true' ? 't.archived = TRUE' : 't.archived = FALSE');

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(parseInt(req.query.limit, 10) || 500, 1000);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

  // Filtered to exactly one category, one tech, or one instrument family ->
  // that's a real queue, so show it in its explicit, reorderable order (see
  // migrations 007 and 015). Anything broader (browsing everything, or more
  // than one of those filters at once — those don't share a single queue)
  // falls back to the old priority/recency sort, since there's no one queue
  // order that spans multiple categories, techs, or families.
  //
  // Every queue axis below is now prefixed with the queue *section* — status
  // is the primary grouping everywhere a queue exists (Queue page,
  // dashboard), and the axis-specific position column is just the
  // tiebreaker *within* a section. A section is one status, or several
  // statuses sharing a meta.queue_group (migration 065 — Reservation + Not
  // Started), ranked by its lead status's sort_order (SECTION_RANK) with
  // SECTION_KEY keeping two sections that happen to tie on rank from
  // interleaving. POST /reorder-queue (below) only ever renumbers positions
  // within one section for exactly this reason — the two have to agree.
  //
  // DESC here is deliberate, and separate from Settings -> Ticket statuses'
  // own ordering: that page (and defaultStatusForCategory, which picks a
  // new ticket's starting status) walks ticket_status lowest-sort_order-
  // first — see migration 038 / NOTES.md §2.41 — but the Queue and
  // dashboard read top-to-bottom the other way, highest sort_order first,
  // per §2.43. The two orderings share the same sort_order column on
  // purpose (reordering statuses in Settings still reorders the Queue's
  // sections, just mirrored) — they just walk it from opposite ends.
  //
  // An explicit ?sort= overrides all of the above — it's a deliberate "show
  // me the list this way" choice, not a fallback, so it wins regardless of
  // which filters are active. sort=status orders by the status's own
  // sort_order the same DESC way as every other queue axis here, so it's
  // consistent with what the Queue page already shows rather than a second,
  // conflicting notion of "status order."
  // sort=date (Q3) orders by drop-off date — when the instrument physically
  // landed in the shop, not due_date or created_at — with the usual
  // updated_at tiebreak for rows sharing (or missing) a drop-off date.
  //
  // Queue page sort modes (Nov 2026): the Queue always sends one of
  // date / status / priority now, and date is the tiebreak inside the other
  // two -- status sections are oldest-first *within* each section (it
  // replaced the drag-and-drop position there; the shop dropped manual
  // reordering), and priority tiers likewise. Within a shared section
  // (Reservation + Not Started) the date wins over which member status a
  // ticket has: the box is one list. The positioned-queue branches below are
  // only reached by callers that send no ?sort (the dashboard).
  const BY_DATE = 't.drop_off_date NULLS LAST, t.updated_at DESC';
  let orderBy = 'pr.sort_order NULLS LAST, t.updated_at DESC';
  let extraJoin = '';
  if (req.query.sort === 'status') {
    orderBy = `${SECTION_RANK} DESC NULLS LAST, ${SECTION_KEY}, ${BY_DATE}`;
  } else if (req.query.sort === 'date') {
    orderBy = BY_DATE;
  } else if (req.query.sort === 'priority') {
    orderBy = `pr.sort_order NULLS LAST, ${BY_DATE}`;
  } else if (req.query.category && !req.query.technician_id) {
    orderBy = `${SECTION_RANK} DESC NULLS LAST, ${SECTION_KEY}, t.category_queue_position NULLS LAST, t.updated_at DESC`;
  } else if (technicianParamIdx && !req.query.category) {
    // Order by *this* tech's position for this ticket specifically — a
    // ticket can be #2 for one assigned tech and #7 for another.
    extraJoin = ` LEFT JOIN ticket_technicians tt_order
                    ON tt_order.ticket_id = t.id AND tt_order.employee_id = $${technicianParamIdx}`;
    orderBy = `${SECTION_RANK} DESC NULLS LAST, ${SECTION_KEY}, tt_order.queue_position NULLS LAST, t.updated_at DESC`;
  } else if (req.query.instrument_family && !req.query.category && !req.query.technician_id) {
    // Third queue axis (migration 015): a family, e.g. every Rhodes job,
    // in its own deliberate order independent of category or tech.
    orderBy = `${SECTION_RANK} DESC NULLS LAST, ${SECTION_KEY}, t.family_queue_position NULLS LAST, t.updated_at DESC`;
  } else if (req.query.technician_id === 'unassigned' && !req.query.category && !req.query.instrument_family) {
    // Not a positioned queue (an unassigned ticket has no tech_queue_position
    // to speak of), but the dashboard's "Unassigned" list still wants status
    // grouping — tiebroken by priority same as the no-filter fallback below.
    orderBy = `${SECTION_RANK} DESC NULLS LAST, ${SECTION_KEY}, pr.sort_order NULLS LAST, t.updated_at DESC`;
  }

  const { rows } = await query(
    `${TICKET_SELECT}${extraJoin} ${where}
     ORDER BY ${orderBy}
     LIMIT ${limit}
     OFFSET ${offset}`,
    params,
  );

  // Total matching count (ignoring limit/offset) so callers that paginate
  // (currently just DashboardView's "Assigned to me"/"Unassigned" lists)
  // know how many pages there are. A header, not a body-shape change, so
  // every other caller of GET /tickets keeps getting a plain array back.
  const { rows: countRows } = await query(
    `SELECT count(*)::int AS total
       FROM tickets t
       LEFT JOIN instruments i ON i.id = t.instrument_id
       LEFT JOIN customers   c ON c.id = t.customer_id
       ${where}`,
    params,
  );
  res.set('X-Total-Count', String(countRows[0].total));
  res.json(rows);
}));

// ---------------------------------------------------------------------------
// Board summary — counts per status, for the dashboard
// ---------------------------------------------------------------------------
router.get('/summary', asyncHandler(async (req, res) => {
  const { rows } = await query(`
    SELECT s.key, s.label, s.sort_order, COALESCE(counts.n, 0)::int AS count
      FROM settings s
      LEFT JOIN (
        SELECT status_key, count(*) AS n FROM tickets WHERE archived = FALSE GROUP BY status_key
      ) counts ON counts.status_key = s.key
     WHERE s.category = 'ticket_status'
     ORDER BY s.sort_order, s.id
  `);
  const totals = await query(`
    SELECT
      (SELECT count(*)::int FROM tickets WHERE archived = FALSE) AS open_tickets,
      (SELECT COALESCE(sum(hours), 0)::numeric FROM hours_log
        WHERE worked_on >= date_trunc('week', CURRENT_DATE)) AS hours_this_week,
      (SELECT count(*)::int FROM tickets
        WHERE archived = FALSE
          AND NOT EXISTS (SELECT 1 FROM ticket_technicians tt WHERE tt.ticket_id = tickets.id))
        AS unassigned
  `);
  res.json({ by_status: rows, totals: totals.rows[0] });
}));

// ---------------------------------------------------------------------------
// Detail — ticket plus every child collection
// ---------------------------------------------------------------------------
router.get('/:id', asyncHandler(async (req, res) => {
  const { rows } = await query(`${TICKET_SELECT} WHERE t.id = $1`, [req.params.id]);
  const ticket = rows[0];
  if (!ticket) throw notFound('Ticket not found');

  // N9: a multi-instrument job's sibling tickets all share the same
  // source_ticket_id (whichever of them is "primary" — see POST /tickets'
  // multi-instrument handling below) rather than pointing at each other,
  // so a sibling's own detail page needs a dedicated query to find the
  // rest of the family — child_tickets (below) only ever looks *down* from
  // a parent, and this ticket's own source_ticket_id/source_ticket_title
  // (from TICKET_SELECT) only shows the single backlink up to the primary.
  // No-op query when this ticket isn't itself a child of anything.
  const siblingsQuery = ticket.source_ticket_id
    ? query(
      `SELECT id, title, category_label_snapshot, status_key, status_label_snapshot
         FROM tickets
        WHERE source_ticket_id = $1 AND id != $2 AND archived = FALSE
        ORDER BY created_at`,
      [ticket.source_ticket_id, ticket.id],
    )
    : Promise.resolve({ rows: [] });

  const [
    estimates, hours, qc, attachments, history, shipmentRows, invoiceRows, childRows, siblingRows,
    linkRows, noteRows, qcTaskReviewRows,
  ] = await Promise.all([
    query(`SELECT e.*, emp.name AS created_by_name
             FROM estimates e LEFT JOIN employees emp ON emp.id = e.created_by
            WHERE e.ticket_id = $1 ORDER BY e.created_at DESC`, [req.params.id]),
    query(`SELECT h.*, emp.name AS employee_name
             FROM hours_log h JOIN employees emp ON emp.id = h.employee_id
            WHERE h.ticket_id = $1 ORDER BY h.worked_on DESC, h.logged_at DESC`, [req.params.id]),
    // Q6: required_signoffs comes from the round's template (defaults to
    // 1 when there isn't one — an ad-hoc round behaves like it always
    // did), and signoffs is the full per-person list backing that round's
    // progress — qc_checks.reviewer_id/signed_off_at only ever reflect
    // "closed, and by whom most recently," not who all signed.
    // checklist_template_id / checklist_override_name: set when someone
    // switched this round onto a different checklist than its standard one
    // (migration 071); template_name is the standard one's name.
    query(`SELECT q.*, emp.name AS reviewer_name, s.label AS tier_label,
                  COALESCE(qt.required_signoffs, 1) AS required_signoffs,
                  qt.name AS template_name, ct.name AS checklist_override_name,
                  COALESCE(signoffs.rows, '[]'::json) AS signoffs
             FROM qc_checks q
             LEFT JOIN employees emp ON emp.id = q.reviewer_id
             LEFT JOIN settings s ON s.category = 'qc_tier' AND s.key = q.tier_key
             LEFT JOIN qc_templates qt ON qt.id = q.template_id
             LEFT JOIN qc_templates ct ON ct.id = q.checklist_template_id
             LEFT JOIN LATERAL (
               SELECT json_agg(
                        json_build_object(
                          'reviewer_id', cs.reviewer_id, 'reviewer_name', e2.name,
                          'passed', cs.passed, 'signed_off_at', cs.signed_off_at
                        ) ORDER BY cs.signed_off_at
                      ) AS rows
                 FROM qc_check_signoffs cs JOIN employees e2 ON e2.id = cs.reviewer_id
                WHERE cs.qc_check_id = q.id
             ) signoffs ON TRUE
            WHERE q.ticket_id = $1 ORDER BY q.round_number`, [req.params.id]),
    query(`SELECT a.*, emp.name AS uploader_name
             FROM ticket_attachments a LEFT JOIN employees emp ON emp.id = a.uploader_id
            WHERE a.ticket_id = $1 ORDER BY a.uploaded_at DESC`, [req.params.id]),
    query(`SELECT l.*, emp.name AS changed_by_name
             FROM status_change_log l LEFT JOIN employees emp ON emp.id = l.changed_by
            WHERE l.ticket_id = $1 ORDER BY l.changed_at DESC`, [req.params.id]),
    // items (migration 040): other already-existing tickets' instruments
    // grouped onto this same shipment — see TicketShipment.vue's "+ Add
    // instrument" and shipments.js's POST /:id/items. own_tracking_number
    // is per item, NULL meaning "shares this shipment's own box/tracking
    // number" — that's the whole one-box-vs-separate-boxes toggle.
    query(
      `SELECT s.*, COALESCE(items.rows, '[]'::json) AS items
         FROM shipments s
         LEFT JOIN LATERAL (
           SELECT json_agg(
                    json_build_object(
                      'id', si.id,
                      'instrument_id', si.instrument_id,
                      'instrument_label', COALESCE(i2.nickname, i2.model, i2.family, 'Instrument'),
                      'source_ticket_id', si.source_ticket_id,
                      'source_ticket_title', t2.title,
                      'own_tracking_number', si.own_tracking_number
                    ) ORDER BY si.created_at
                  ) AS rows
             FROM shipment_items si
             LEFT JOIN instruments i2 ON i2.id = si.instrument_id
             LEFT JOIN tickets     t2 ON t2.id = si.source_ticket_id
            WHERE si.shipment_id = s.id
         ) items ON TRUE
        WHERE s.ticket_id = $1 ORDER BY s.created_at`,
      [req.params.id],
    ),
    query('SELECT * FROM invoices WHERE ticket_id = $1 ORDER BY created_at', [req.params.id]),
    // Sub-tickets: any ticket created *from* this one (the "Create shipping
    // ticket" button, or the general "Add sub-ticket" form — both just set
    // source_ticket_id on a normal POST /tickets). Lets the parent link
    // forward to all of its children, not just each child linking back via
    // source_ticket_id/source_ticket_title.
    query(`SELECT c.id, c.title, c.category_key, c.category_label_snapshot,
                  c.status_key, c.status_label_snapshot, c.is_shipping,
                  COALESCE(techs.technicians, '[]'::json) AS technicians
             FROM tickets c
             LEFT JOIN LATERAL (
               SELECT json_agg(
                        json_build_object('id', e2.id, 'name', e2.name, 'queue_position', tt.queue_position)
                        ORDER BY tt.queue_position NULLS LAST, e2.name
                      ) AS technicians
                 FROM ticket_technicians tt
                 JOIN employees e2 ON e2.id = tt.employee_id
                WHERE tt.ticket_id = c.id
             ) techs ON TRUE
            WHERE c.source_ticket_id = $1 AND c.archived = FALSE
            ORDER BY c.created_at`, [req.params.id]),
    siblingsQuery,
    query('SELECT * FROM ticket_links WHERE ticket_id = $1 ORDER BY position, id', [req.params.id]),
    // Published notes (migration 061), oldest first -- read like a thread.
    query(`SELECT n.*, emp.name AS created_by_name
             FROM ticket_notes n LEFT JOIN employees emp ON emp.id = n.created_by
            WHERE n.ticket_id = $1 ORDER BY n.created_at, n.id`, [req.params.id]),
    // (Vendor work -- ticket_vendor_work, migration 064 -- used to be read
    // here as `vendor_work`. Folded into Vendor Orders by migration 081.)
    // QC task reviews (migration 067): the pass/fail/N-A mark each QC round
    // has put on a completed task. Flat list across all of the ticket's
    // rounds; TicketQc.vue groups it by qc_check_id.
    query(`SELECT r.qc_check_id, r.ticket_task_id, r.status, r.comment, r.reviewed_at,
                  r.reviewed_by, emp.name AS reviewed_by_name
             FROM qc_task_reviews r
             JOIN qc_checks q ON q.id = r.qc_check_id
             LEFT JOIN employees emp ON emp.id = r.reviewed_by
            WHERE q.ticket_id = $1`, [req.params.id]),
  ]);

  res.json({
    ...ticket,
    // The ticket page's Shopify badge links here. myshopify.com/admin/...
    // redirects to the order in the current admin.
    shopify_order_url: ticket.shopify_order_id && config.shopify.shopDomain
      ? `https://${config.shopify.shopDomain}/admin/orders/${ticket.shopify_order_id}`
      : null,
    estimates: estimates.rows,
    hours_log: hours.rows,
    qc_checks: qc.rows,
    qc_task_reviews: qcTaskReviewRows.rows,
    attachments: attachments.rows,
    status_history: history.rows,
    shipments: shipmentRows.rows,
    invoices: invoiceRows.rows,
    child_tickets: childRows.rows,
    sibling_tickets: siblingRows.rows,
    links: linkRows.rows,
    notes_log: noteRows.rows,
  });
}));

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------
// Resolve category/priority/status/tech-level for a *new* ticket (status
// defaults to the first non-retired one by sort order). Named distinctly
// from PATCH's local `resolved` below — that one is partial/optional and
// unrelated to this.
// N2a: the sub-category mechanism. A sub-category is just another
// ticket_category settings row whose meta.parent_key names this ticket's
// actual category — see backend/src/services/settings.js. Resolving it
// here (rather than trusting the client) means a stale/mismatched pairing
// (picking a Custom Shop sub-category on a Housekeeping ticket, say) fails
// loudly instead of silently mislabeling the ticket.
async function resolveSubcategory(categoryKey, subcategoryKey, otherText) {
  if (!subcategoryKey) {
    if (otherText) throw badRequest('subcategory_other_text was given without a subcategory_key');
    return null;
  }
  const sub = await settings.resolveActive('ticket_category', subcategoryKey);
  if (!sub.meta || sub.meta.parent_key !== categoryKey) {
    throw badRequest(`'${sub.label}' is not a sub-category of this ticket's category`);
  }
  if (otherText && !sub.meta.allow_free_text) {
    throw badRequest(`'${sub.label}' does not accept free text`);
  }
  return sub;
}

async function resolveNewTicketFields(b) {
  if (!b.category_key) throw badRequest('category_key is required');
  if (!b.priority_key) throw badRequest('priority_key is required');

  // A sub-ticket ("Add sub-ticket" on any ticket, or the "Create shipping
  // ticket" button) is just a normal ticket with source_ticket_id set —
  // checked here so a bad/deleted parent id fails with a clear message
  // instead of surfacing the tickets_source_ticket_id_fkey constraint as a
  // raw 500.
  if (b.source_ticket_id) {
    const { rows } = await query('SELECT id FROM tickets WHERE id = $1', [b.source_ticket_id]);
    if (!rows[0]) throw badRequest(`Parent ticket #${b.source_ticket_id} not found`);
  }

  const [category, priority] = await Promise.all([
    settings.resolveActive('ticket_category', b.category_key),
    settings.resolveActive('priority_tier', b.priority_key),
  ]);

  const subcategory = await resolveSubcategory(category.key, b.subcategory_key, b.subcategory_other_text);

  // Status options are category- *and* is_shipping-aware (e.g. a shipping
  // sub-ticket only offers Not Started/In Progress/Done — see NOTES.md and
  // migration 028) — resolve/default against this ticket's actual category
  // and shipping flag rather than the raw settings list.
  const isShipping = b.is_shipping === true;
  const status = b.status_key
    ? await settings.resolveStatusForCategory(b.status_key, category.key, isShipping)
    : await settings.defaultStatusForCategory(category.key, isShipping);

  let techLevel = null;
  if (b.tech_level_key) techLevel = await settings.resolveActive('tech_level', b.tech_level_key);

  // Default assignment (Settings -> a category's "Default assignee"): only
  // kicks in when nobody named any technicians explicitly, and only if that
  // employee is still active — a departed shipping manager should never
  // silently keep collecting new tickets. Settings offers the picker on
  // sub-categories too (Orders & Shipping -> Shopify, say), but only the
  // top-level category's used to be read; a sub-category's own assignee
  // now wins, falling back to its parent's when it has none (or theirs has
  // left).
  let defaultAssignedTechIds = [];
  const explicitTechnicianIds = Array.isArray(b.technician_ids) ? b.technician_ids : [];
  const assigneeCandidates = [subcategory, category]
    .map((row) => row && row.meta && row.meta.default_assignee_id)
    .filter(Boolean);
  if (!explicitTechnicianIds.length && assigneeCandidates.length) {
    const { rows } = await query(
      'SELECT id FROM employees WHERE id = ANY($1::int[]) AND active = TRUE',
      [assigneeCandidates],
    );
    const activeIds = new Set(rows.map((r) => r.id));
    const pick = assigneeCandidates.map(Number).find((id) => activeIds.has(id));
    if (pick) defaultAssignedTechIds = [pick];
  }

  return {
    category, priority, status, techLevel, subcategory, defaultAssignedTechIds,
  };
}

// Small shared helpers so insertTicketRow and PATCH /:id (below) don't each
// re-derive "what family is this instrument" / "what's the back of that
// family's queue" their own way.
async function instrumentFamily(client, instrumentId) {
  if (!instrumentId) return null;
  const { rows } = await client.query('SELECT family FROM instruments WHERE id = $1', [instrumentId]);
  return rows[0] ? rows[0].family : null;
}

async function nextFamilyQueuePosition(client, family) {
  const { rows } = await client.query(
    `SELECT COALESCE(MAX(t2.family_queue_position), 0) + 10 AS next
       FROM tickets t2 JOIN instruments i2 ON i2.id = t2.instrument_id
      WHERE i2.family = $1 AND t2.archived = FALSE`,
    [family],
  );
  return rows[0].next;
}

// Insert the ticket + its creation status_change_log entry + its technician
// assignments on an already-open client, given fields already resolved by
// the function above. Callers own the transaction: the POST / route wraps
// this in its own withTransaction; routes/purchases.js calls it inside a
// larger one that also writes the instrument and purchase rows, so a
// failure partway through never leaves an orphaned ticket.
/**
 * Ticket flags (migration 103): `b.flags` is the ticket's whole flag list,
 * as ticket_flag settings keys. Returns the de-duplicated list, or
 * undefined when the body doesn't mention flags (nothing to change).
 * Retired flags are accepted: a ticket keeps a retired flag (it's only
 * hidden), and the ticket page sends the whole list back when one
 * checkbox changes, so those keys come along with it.
 */
async function readFlags(client, b) {
  if (b.flags === undefined || b.flags === null) return undefined;
  if (!Array.isArray(b.flags) || b.flags.some((k) => typeof k !== 'string')) {
    throw badRequest('flags must be a list of flag keys');
  }
  const keys = [...new Set(b.flags.map((k) => k.trim()).filter(Boolean))];
  if (!keys.length) return [];
  const { rows } = await client.query(
    "SELECT key FROM settings WHERE category = 'ticket_flag' AND key = ANY($1::text[])",
    [keys],
  );
  const known = new Set(rows.map((r) => r.key));
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length) throw badRequest(`Unknown ticket flag: ${unknown.join(', ')}`);
  return keys;
}

async function insertTicketRow(client, b, resolved, createdById) {
  const flags = (await readFlags(client, b)) ?? null;
  const {
    category, priority, status, techLevel, subcategory, defaultAssignedTechIds,
  } = resolved;
  const technicianIds = [...new Set(
    (Array.isArray(b.technician_ids) && b.technician_ids.length ? b.technician_ids : defaultAssignedTechIds)
      .map(Number)
      .filter((n) => Number.isFinite(n)),
  )];

  // New tickets always land at the bottom of the category queue they
  // participate in — the same "back of the line" rule as the old implicit
  // ordering, just made explicit and persisted instead of falling out of
  // updated_at. See migration 007 for category queues, and 013 for why each
  // assigned tech gets their own queue position rather than the ticket
  // having just one.
  const { rows: catRows } = await client.query(
    `SELECT COALESCE(MAX(category_queue_position), 0) + 10 AS next
       FROM tickets WHERE category_key = $1 AND archived = FALSE`,
    [category.key],
  );
  const categoryQueuePosition = catRows[0].next;

  // Same "back of the line" rule, on the instrument-family axis (migration
  // 015) — only applies when this ticket actually has an instrument.
  const family = await instrumentFamily(client, b.instrument_id || null);
  const familyQueuePosition = family ? await nextFamilyQueuePosition(client, family) : null;

  const { rows } = await client.query(
    `INSERT INTO tickets (
       title, ticket_name, category_key, category_label_snapshot,
       priority_key, priority_label_snapshot,
       status_key, status_label_snapshot,
       tech_level_key, tech_level_label_snapshot,
       subcategory_key, subcategory_label_snapshot, subcategory_other_text,
       instrument_id, customer_id, shop_contact_id,
       notes, drop_off_date, due_date, multi_instrument, vendor_tracks,
       shopify_order_id, qc_required, created_by,
       category_queue_position, source_ticket_id, source_estimate_id,
       family_queue_position, is_shipping, recurring_ticket_template_id, flags
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
               COALESCE($21,'{}'::jsonb),$22,COALESCE($23,TRUE),$24,$25,$26,$27,$28,$29,$30,COALESCE($31,'{}'::text[]))
     RETURNING *`,
    [
      String(b.title).trim(),
      // migration 057: the free-text slot a Standardize template can pull
      // in via {ticket_name} -- stored whenever supplied regardless of
      // whether this category's own template references it, same as
      // `notes`/`drop_off_date` etc. below aren't gated on a category flag.
      b.ticket_name || null,
      category.key, category.label,
      priority.key, priority.label,
      status.key, status.label,
      techLevel ? techLevel.key : null, techLevel ? techLevel.label : null,
      subcategory ? subcategory.key : null,
      subcategory ? subcategory.label : null,
      b.subcategory_other_text || null,
      b.instrument_id || null,
      b.customer_id || null,
      b.shop_contact_id || null,
      // tickets.notes is no longer written (migration 061) -- b.notes
      // becomes this ticket's first published note instead, just below.
      null,
      b.drop_off_date || null,
      b.due_date || null,
      b.multi_instrument === true,
      b.vendor_tracks ? JSON.stringify(b.vendor_tracks) : null,
      b.shopify_order_id || null,
      b.qc_required,
      createdById,
      categoryQueuePosition,
      b.source_ticket_id || null,
      b.source_estimate_id || null,
      familyQueuePosition,
      // Set only by the "Ship this instrument" flow below — not a normal
      // POST /tickets field (see resolveNewTicketFields's isShipping,
      // which reads this same b.is_shipping to pick the right status set).
      b.is_shipping === true,
      // Set only by services/recurringTickets.js's fireTemplate() — every
      // other caller (POST /tickets, purchases.js, the shipping-ticket
      // flow) leaves this unset and it stays NULL, same posture as
      // source_ticket_id/source_estimate_id above.
      b.recurring_ticket_template_id || null,
      // Migration 103 — already checked against the ticket_flag settings
      // (readFlags, top of this function). Callers that build their own
      // object (Shopify webhook, purchases, recurring templates) never set
      // it, so they start with none.
      flags,
    ],
  );
  const created = rows[0];

  // Every creation path's `notes` lands here, in the same transaction as
  // the ticket. A note with an author is queued for the customer's Xero
  // history; POST / below pushes it once this transaction commits, and
  // every other path's is picked up by the next Xero sync.
  await insertNote(client, { ticketId: created.id, body: b.notes, createdBy: createdById });

  await client.query(
    `INSERT INTO status_change_log (ticket_id, old_status, new_status, old_label, new_label, changed_by, note)
     VALUES ($1, NULL, $2, NULL, $3, $4, 'Ticket created')`,
    [created.id, status.key, status.label, createdById],
  );

  // Each assigned tech joins their own queue at the bottom of it, same
  // "back of the line" rule as the category queue above.
  for (const employeeId of technicianIds) {
    const { rows: techRows } = await client.query(
      `SELECT COALESCE(MAX(tt.queue_position), 0) + 10 AS next
         FROM ticket_technicians tt
         JOIN tickets t2 ON t2.id = tt.ticket_id
        WHERE tt.employee_id = $1 AND t2.archived = FALSE`,
      [employeeId],
    );
    await client.query(
      `INSERT INTO ticket_technicians (ticket_id, employee_id, queue_position, assigned_by)
       VALUES ($1, $2, $3, $4)`,
      [created.id, employeeId, techRows[0].next, createdById],
    );
  }

  // A ticket whose whole point is usually its own title ("Clean
  // bathroom", "AM Inbox Clearing", any plain Daily To-Do, "Ship this
  // instrument") — auto-creating one ticket_tasks row from that title
  // means it shows up on its assignee's dashboard the moment the
  // ticket's status unlocks tasks (meta.unlocks_tasks — migration 022),
  // the same way any other task does, rather than needing someone to
  // open the ticket and add one by hand first. Which categories get this
  // is a Settings-editable per-category meta flag
  // (ticket_category.meta.auto_task_from_title, migration 051) rather
  // than a hardcoded category key — this used to check
  // `category.key === 'housekeeping'` directly, exactly the kind of
  // hardcoded-key fragility N4a already called out elsewhere (see
  // NOTES.md); Housekeeping and Daily To-Do's both have the flag set
  // today. Shipping tickets get the same treatment via the is_shipping
  // flag instead of a category flag, since "is this a shipping job" is
  // already tracked per-ticket rather than per-category (migration 028)
  // — 'orders_shipping' also carries real billable orders that shouldn't
  // all get an auto-task just for being in that category, so this checks
  // the ticket's own resolved is_shipping instead of category.key. Every
  // ticket-creation path funnels through this one function (manual
  // creation, the "+ Add sub-ticket" form, and — the most common case by
  // volume — services/recurringTickets.js's daily/weekly firings), so
  // this one insert covers all of them instead of repeating the same
  // check at each call site. position 10 since a fresh ticket has no
  // other tasks yet to sit behind (same MAX(...)+10 convention as
  // category_queue_position, just starting from empty).
  if ((category.meta && category.meta.auto_task_from_title) || created.is_shipping) {
    await client.query(
      `INSERT INTO ticket_tasks (ticket_id, title, technician_id, position, created_by)
       VALUES ($1, $2, $3, 10, $4)`,
      [created.id, created.title, technicianIds[0] || null, createdById],
    );
  }

  return created;
}

// N10/naming panel: standardized ticket title, now driven by a
// per-category template instead of one hardcoded format — see Settings ->
// Ticket categories -> Naming (ticket_category.meta.naming_template /
// meta.naming_enforced). DEFAULT_NAMING_TEMPLATE below reproduces N10's
// original fixed format exactly, and is what every pre-existing category
// was seeded with (migration 056), so nothing changes for anyone until an
// admin actually edits a category's template.
//
// Template syntax is deliberately small: `{token}` substitutes a value
// (empty string if that piece isn't on this ticket), and a `[...]` group
// is dropped in its entirety — including any literal punctuation inside
// it — unless at least one token inside it has a value; groups don't
// nest. That's enough to express "only show the dash if there's a
// customer" and "only show the quotes if there's a nickname" without a
// bigger templating engine. A leftover dangling separator at either end
// (e.g. a customer-only ticket under a template that leads with
// `[{customer} - ]`) is trimmed in the final cleanup pass regardless.
const NAMING_TOKENS = {
  // {category}/{ticket_name} added alongside the original customer/
  // instrument tokens so a Standardize category can fold in the ticket's
  // own category label and a person's free-typed text (e.g.
  // `{category}: {ticket_name}` -> "Housekeeping: Mop the floors") --
  // see migration 057. categoryLabel is resolved fresh from whichever
  // category composeTicketTitle was actually called for (same as every
  // other token here being resolved fresh, never snapshotted); ticketName
  // comes from the ticket's own persisted ticket_name column, since
  // unlike the rest it isn't derivable from anything else on the ticket.
  category: (ctx) => ctx.categoryLabel,
  ticket_name: (ctx) => ctx.ticketName,
  customer: (ctx) => ctx.customerName,
  // Quotes live in DEFAULT_NAMING_TEMPLATE's own `["{nickname}"]` group,
  // not here -- a token that pre-quoted itself would double up with any
  // template (including a custom one) that also quotes it literally.
  nickname: (ctx) => ctx.nickname,
  year: (ctx) => ctx.year,
  family: (ctx) => ctx.familyLabel,
  model: (ctx) => ctx.modelLeaf,
};

const DEFAULT_NAMING_TEMPLATE = '[{customer} - ]["{nickname}"][ {year}][ {family}][ {model}]';

function renderNamingTemplate(template, ctx) {
  let out = String(template || DEFAULT_NAMING_TEMPLATE).replace(/\[([^[\]]*)\]/g, (_, inner) => {
    let any = false;
    const rendered = inner.replace(/\{(\w+)\}/g, (m, name) => {
      const val = (NAMING_TOKENS[name] ? NAMING_TOKENS[name](ctx) : '') || '';
      if (val) any = true;
      return val;
    });
    return any ? rendered : '';
  });
  out = out.replace(/\{(\w+)\}/g, (m, name) => (NAMING_TOKENS[name] ? NAMING_TOKENS[name](ctx) : '') || '');
  // Collapse-then-trim before stripping a dangling leading/trailing
  // separator -- a dropped group can leave the separator sitting right
  // before a trailing space (e.g. "Dolly Jones - "), and the trim has to
  // happen first or the separator is never actually the last character
  // when the dangling-separator regexes below run.
  // ':' joins the strip set alongside the original dash/comma/pipe --
  // {category}: {ticket_name} is exactly the shape this feature exists
  // for, and a blank {ticket_name} used to leave a dangling "Category:"
  // behind (migration 057).
  // A blank token right after a colon can leave "Shipping: - Joe Biden"
  // (migration 062's `Shipping: {ticket_name}[ - {customer}]` with nothing
  // typed yet) -- collapse a colon followed straight by another separator.
  return out.replace(/\s+/g, ' ')
    .replace(/:\s*[-\u2013\u2014,|]\s*/g, ': ')
    .trim()
    .replace(/^[-\u2013\u2014,:|]\s*/, '')
    .replace(/\s*[-\u2013\u2014,:|]$/, '')
    .trim();
}

// Migration 062: three Title-box behaviors per category (or sub-category),
// replacing the old on/off naming_enforced -- see that migration's header.
// A row that predates naming_mode falls back to its naming_enforced flag.
const NAMING_MODES = ['suggest', 'prefill', 'standardize'];

function namingModeOf(meta) {
  if (meta && NAMING_MODES.includes(meta.naming_mode)) return meta.naming_mode;
  return meta && meta.naming_enforced ? 'standardize' : 'suggest';
}

/**
 * Which template/mode names a ticket: its sub-category's, when that
 * sub-category has a template of its own (Orders & Shipping's Shipping /
 * Shopify / uShip -- migration 062), otherwise its top-level category's.
 * `subcategory` may be null.
 */
function namingFor(category, subcategory) {
  const source = subcategory && subcategory.meta && subcategory.meta.naming_template ? subcategory : category;
  const meta = (source && source.meta) || {};
  return {
    template: meta.naming_template || null,
    mode: namingModeOf(meta),
    nameLabel: meta.naming_name_label || 'Name',
  };
}

function templateUsesToken(template, token) {
  return new RegExp(`\\{${token}\\}`).test(String(template || DEFAULT_NAMING_TEMPLATE));
}

// `model` on `instruments` is still a plain string (the InstrumentModelPicker/
// estimate-wizard's cascading tree pick, flattened to a " / "-joined chain
// like "Mark I / Stage 73", or manual free text) — there's no live FK back
// to the instrument_models node it came from, so "the model" for a title
// is taken to be the last segment of that chain (modelLeaf below): the
// specific model someone actually picked, not the whole era/mark path
// leading to it. A manual free-text entry with no " / " in it is its own
// single "leaf" and passes through unchanged.
function modelLeaf(model) {
  if (!model) return '';
  const segments = String(model).split('/').map((s) => s.trim()).filter(Boolean);
  return segments.length ? segments[segments.length - 1] : '';
}

// POST /tickets reaches for this when the request didn't supply a title of
// its own (see below), and quotes.js's createTicketsForEstimate calls it
// for a ticket spun off an estimate, so every ticket-creation path renders
// an instrument identically no matter where it came from — both now pass
// the resolved category's own naming_template through `template` (falling
// back to DEFAULT_NAMING_TEMPLATE when a category hasn't set one).
// Deliberately NOT wired into resolveNewTicketFields/insertTicketRow
// themselves, so the other callers of those two functions (fleet
// restorations, inventory purchases, Shopify orders, the
// create-shipping-ticket route) keep supplying their own explicit titles
// completely unaffected, exactly as the boss-list scope doc asked.
// Migration 101: one restoration queue. A Repairs & Restoration ticket on a
// stock piece (shop-owned or consigned) with nobody on it is the shop's own
// restoration-for-sale, and says so: "Inventory — <the usual title>". Once
// a buyer is on it the template's {customer} takes over. Callers pass the
// ticket's category as extra.categoryKey; without it nothing changes.
//
// Two overrides for callers inside a transaction whose changes the pool
// can't see yet (a sale being recorded, a piece being bought):
//   extra.customerName  the name to use when there's no customer record
//   extra.stock         true/false instead of reading the instrument's owner
//   extra.db            a transaction client to read the instrument through
const STOCK_TITLE_CATEGORY_KEYS = new Set(['repairs_restoration']);
const STOCK_TITLE_PREFIX = 'Inventory — ';

async function composeTicketTitle(customerId, instrumentId, template, extra = {}) {
  let customerName = '';
  if (customerId) {
    const { rows } = await query('SELECT name FROM customers WHERE id = $1', [customerId]);
    if (rows[0] && rows[0].name) customerName = rows[0].name;
  }

  let nickname = '';
  let year = '';
  let familyLabel = '';
  let leaf = '';
  let stock = false;
  if (instrumentId) {
    const { rows } = await (extra.db || { query }).query(
      'SELECT nickname, model, year, family, ownership FROM instruments WHERE id = $1', [instrumentId],
    );
    if (rows[0]) {
      stock = rows[0].ownership !== 'customer';
      nickname = rows[0].nickname || '';
      year = rows[0].year ? String(rows[0].year).trim() : '';
      familyLabel = rows[0].family ? (FAMILY_LABELS[rows[0].family] || rows[0].family) : '';
      leaf = modelLeaf(rows[0].model);
    }
  }

  // categoryLabel/ticketName (migration 057): both optional, and both
  // default to '' as an empty token would -- a caller that doesn't pass
  // `extra` at all (there were only two before this: POST /tickets and
  // quotes.js's createTicketsForEstimate) renders exactly as it always
  // has, {category}/{ticket_name} included only for callers that opt in.
  if (!customerName && extra.customerName) customerName = String(extra.customerName);
  if (typeof extra.stock === 'boolean') stock = extra.stock;
  const title = renderNamingTemplate(template, {
    customerName,
    nickname,
    year,
    familyLabel,
    modelLeaf: leaf,
    categoryLabel: extra.categoryLabel || '',
    ticketName: extra.ticketName || '',
  });
  if (stock && !customerName && title && STOCK_TITLE_CATEGORY_KEYS.has(extra.categoryKey)) {
    return `${STOCK_TITLE_PREFIX}${title}`;
  }
  return title;
}

router.post('/', asyncHandler(async (req, res) => {
  const b = req.body || {};

  // is_shipping used to be settable only by the "Ship this instrument"
  // flow below (create-shipping-ticket) — a normal ticket-creation request
  // couldn't set it on itself, since it silences the Estimate/Hours/QC/
  // Invoicing cards and loosens which statuses apply (see migration 028).
  // That's still true for every OTHER category — a client can't sneak
  // is_shipping: true onto a Repairs & Restoration ticket — but every
  // ticket manually created under Orders & Shipping *is* one: there's no
  // longer a checkbox asking (see NOTES.md), because in practice nobody
  // was creating a real billable order by hand through this form — those
  // arrive automatically via the Shopify webhook (routes/shopifyWebhooks.js,
  // which calls insertTicketRow directly and never sets is_shipping, so
  // this line has no effect on that path at all). Every other caller of
  // resolveNewTicketFields/insertTicketRow still builds its own plain
  // object rather than forwarding a raw request body.
  //
  // Resolved before the title below now (it used to come after) since the
  // naming panel needs to know this ticket's category to know whether it's
  // even allowed to keep a client-supplied title at all.
  const category = await settings.resolveActive('ticket_category', b.category_key);
  const isShipping = category.key === 'orders_shipping';

  // N1: title used to be flatly required; a walk-in ticket with a customer
  // and/or instrument picked now gets one composed for it instead (see
  // composeTicketTitle above) — still required when there's neither (e.g.
  // an internal SideQuest with nothing to build a name from), same as
  // before. NewTicketForm.vue mirrors this exact rule client-side so its
  // own title field only becomes required when the preview would be empty.
  //
  // Naming panel: a category with meta.naming_enforced never gets to keep
  // a hand-typed title, even from a raw API call that skips the (locked,
  // read-only) field NewTicketForm.vue shows for it — the generated name
  // is the only name that category's tickets ever get.
  // Migration 062: a sub-category can carry its own template/mode (Orders
  // & Shipping -> Shipping / Shopify / uShip), so it's resolved here, ahead
  // of resolveNewTicketFields (which resolves it again -- same checks).
  const subcategoryRow = await resolveSubcategory(
    category.key, b.subcategory_key || null, b.subcategory_other_text || null,
  );
  const naming = namingFor(category, subcategoryRow);
  const namingEnforced = naming.mode === 'standardize';
  // Naming panel (migration 057): a free-typed slot a category's template
  // can fold in via {ticket_name} (e.g. `{category}: {ticket_name}` ->
  // "Housekeeping: Mop the floors") -- captured before namingEnforced
  // decides what happens to `title` below since the two fields are
  // independent: ticket_name is stored on every ticket that supplies it,
  // whether or not this category's template actually references it.
  const ticketName = (b.ticket_name && String(b.ticket_name).trim()) || '';
  // A Standardize template built around {ticket_name} ("Shipping: {what's
  // being shipped}") says nothing without it.
  if (namingEnforced && !ticketName && templateUsesToken(naming.template, 'ticket_name')) {
    throw badRequest(`${naming.nameLabel} is required`);
  }
  let title = namingEnforced ? '' : (b.title && String(b.title).trim());
  if (!title) {
    title = await composeTicketTitle(
      b.customer_id || null, b.instrument_id || null, naming.template,
      { categoryLabel: category.label, ticketName, categoryKey: category.key },
    );
  }
  if (!title) throw badRequest('title is required');
  // Prefill ("To-Do: " already in the box): submitting the prefix alone,
  // or a blank box (which renders back to that same prefix), isn't a name.
  if (naming.mode === 'prefill') {
    const prefix = renderNamingTemplate(naming.template, { categoryLabel: category.label });
    if (prefix && title.replace(/[\s:|,\u2013\u2014-]+$/, '') === prefix) {
      throw badRequest(`Add a name after "${prefix}:"`);
    }
  }

  const fields = {
    ...b, title, is_shipping: isShipping, ticket_name: ticketName || null,
  };
  const resolved = await resolveNewTicketFields(fields);
  const ticket = await withTransaction(async (client) => {
    const created = await insertTicketRow(client, fields, resolved, req.user.id);
    // Mirrors create-shipping-ticket below: any ticket landing on
    // is_shipping gets its own blank shipment record (checklist
    // auto-seeded from a shipping-kind template for the instrument's
    // family, same as that route) so TicketShipment.vue's card actually
    // has something to render — otherwise the ticket would carry the
    // simplified is_shipping UI with nowhere to record a destination or
    // tracking number. shipping_contact_info lets one "shipping to" note
    // get typed once here and land on every sibling ticket too (N9) when
    // several instruments are going out together to the same place.
    if (isShipping) {
      const shipment = await createShipment(client, {
        ticketId: created.id,
        contactInfo: b.shipping_contact_info || null,
        // Invalid values are rejected inside createShipment (400). Omitted =
        // outbound, same as every shipping ticket before migration 069.
        direction: b.shipping_direction || null,
      });
      return { ...created, shipments: [shipment] };
    }
    return created;
  });

  // After commit: post the intake note to Xero. Not awaited -- ticket
  // creation shouldn't wait on Xero, and the outcome is recorded on the
  // note row (shown on the ticket page) either way.
  pushPendingNotes({ ticketId: ticket.id }).catch((err) => {
    console.error(`[ticket-notes] Xero push for ticket #${ticket.id} failed: ${err.message}`);
  });

  res.status(201).json(ticket);
}));

// ---------------------------------------------------------------------------
// Update
//   Status is free-form (§8): any value may follow any value. Every change is
//   written to status_change_log so the audit trail stands in for a rules engine.
// ---------------------------------------------------------------------------
router.patch('/:id', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const { rows: existingRows } = await query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const existing = existingRows[0];
  if (!existing) throw notFound('Ticket not found');

  // Migration 103: the full flag list when sent, else leave flags alone.
  const patchFlags = (await readFlags({ query }, b)) ?? null;

  // Progress bar (migration 066): optional whole number 1-100. null or ''
  // clears it (the ticket stops showing a bar on the Queue page).
  const progressTouched = b.progress_percent !== undefined;
  let progressPercent = null;
  if (progressTouched && b.progress_percent !== null && b.progress_percent !== '') {
    progressPercent = Number(b.progress_percent);
    if (!Number.isInteger(progressPercent) || progressPercent < 1 || progressPercent > 100) {
      throw badRequest('Progress must be a whole number from 1 to 100, or blank');
    }
  }

  // "Date of Order/Queue" (drop_off_date) is editable from the ticket page.
  // Unlike the COALESCE'd fields below, null here means "clear it" — a
  // missing date is meaningful (the page offers to pull it from Xero) — so
  // whether it was sent at all is its own flag. '' counts as clearing too.
  const dropOffTouched = b.drop_off_date !== undefined;
  let dropOffDate = null;
  if (dropOffTouched && b.drop_off_date !== null && b.drop_off_date !== '') {
    dropOffDate = String(b.drop_off_date);
    const parsed = new Date(`${dropOffDate}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dropOffDate) || Number.isNaN(parsed.getTime())
        || parsed.toISOString().slice(0, 10) !== dropOffDate) {
      throw badRequest('Date of order must be a real date (YYYY-MM-DD), or blank');
    }
  }

  const resolved = {};
  if (b.category_key && b.category_key !== existing.category_key) {
    resolved.category = await settings.resolveActive('ticket_category', b.category_key);
  }
  if (b.priority_key && b.priority_key !== existing.priority_key) {
    resolved.priority = await settings.resolveActive('priority_tier', b.priority_key);
  }
  const effectiveCategoryKey = resolved.category ? resolved.category.key : existing.category_key;
  // is_shipping is set once, at creation (insertTicketRow) — not something
  // PATCH can change, so this always reads the existing ticket's value.
  const isShipping = existing.is_shipping === true;
  let statusAutoReset = false;
  if (b.status_key && b.status_key !== existing.status_key) {
    resolved.status = await settings.resolveStatusForCategory(b.status_key, effectiveCategoryKey, isShipping);
  } else if (resolved.category) {
    // Category is changing but no explicit new status was given — if the
    // ticket's current status isn't valid for the new category (e.g. a
    // Servicing ticket sitting at "QC" moving into Housekeeping, which
    // doesn't have a QC status), re-home it to that category's default
    // rather than silently leaving it stuck on a status the new category
    // can't display.
    const currentStatus = await settings.resolve('ticket_status', existing.status_key);
    if (!settings.statusAppliesToCategory(currentStatus, effectiveCategoryKey, isShipping)) {
      resolved.status = await settings.defaultStatusForCategory(effectiveCategoryKey, isShipping);
      statusAutoReset = true;
    }
  }
  if (b.tech_level_key !== undefined && b.tech_level_key !== existing.tech_level_key) {
    resolved.techLevel = b.tech_level_key
      ? await settings.resolveActive('tech_level', b.tech_level_key)
      : null;
  }

  // N2a: sub-category. Same "explicit touch or category moved out from
  // under it" shape as the status-reset logic above — a subcategory left
  // unmentioned is only cleared if it stops belonging to the (possibly
  // just-changed) category, never dropped just because *something* on the
  // ticket changed.
  let subcategoryChanged = false;
  if (b.subcategory_key !== undefined && b.subcategory_key !== existing.subcategory_key) {
    resolved.subcategory = await resolveSubcategory(
      effectiveCategoryKey, b.subcategory_key, b.subcategory_other_text,
    );
    subcategoryChanged = true;
  } else if (resolved.category && existing.subcategory_key) {
    const currentSub = await settings.resolve('ticket_category', existing.subcategory_key);
    if (!currentSub.meta || currentSub.meta.parent_key !== effectiveCategoryKey) {
      resolved.subcategory = null;
      subcategoryChanged = true;
    }
  }

  // Naming panel (Settings -> Ticket categories -> Naming; meta.naming_enforced
  // + meta.naming_template, routes/tickets.js's composeTicketTitle) — a
  // category that's opted into a standardized name keeps its title in sync
  // with whichever customer/instrument it actually ends up on, the same
  // template POST / seeds a *new* ticket's title from. A free-naming
  // category is untouched here, exactly as before PATCH ever knew about
  // this: swapping the customer or instrument on one never silently
  // rewrites a hand-typed title, and only actually resolves the category's
  // meta (one extra query) when something that could matter — the title
  // itself, or the customer/instrument/category — is actually in this
  // request.
  let titleOverride = b.title === undefined ? null : String(b.title).trim();
  // migration 057: ticket_name (the {ticket_name} free-text slot) is its
  // own column, independent of title -- stored whenever supplied
  // (ticketNameOverride below feeds the UPDATE further down) regardless
  // of whether the ticket's category is enforced, same as titleOverride
  // itself is captured unconditionally above. `null` means "not touched
  // this request" (COALESCE keeps the existing value); '' is a real
  // clear, same convention titleOverride already uses.
  const ticketNameOverride = b.ticket_name === undefined ? null : String(b.ticket_name).trim();
  const categoryChanged = Boolean(resolved.category && resolved.category.key !== existing.category_key);
  const namingRelevantChange = b.customer_id !== undefined || b.instrument_id !== undefined
    || ticketNameOverride !== null || categoryChanged || subcategoryChanged;
  if (namingRelevantChange || titleOverride) {
    const namingCategory = resolved.category || await settings.resolve('ticket_category', effectiveCategoryKey);
    // Migration 062: the sub-category's own template wins when it has one.
    let effectiveSubcategory = null;
    if (subcategoryChanged) effectiveSubcategory = resolved.subcategory || null;
    else if (existing.subcategory_key) {
      effectiveSubcategory = await settings.resolve('ticket_category', existing.subcategory_key);
    }
    const naming = namingFor(namingCategory, effectiveSubcategory);
    if (naming.mode === 'standardize') {
      // "New tickets only" (shop's call when the naming scheme changed in
      // migration 062): a ticket whose current title isn't what its
      // template generates -- typed by hand before the category was
      // standardized, or generated under an older template -- keeps that
      // title when only its customer/instrument/name changes. It's still
      // regenerated on an explicit title edit or a (sub-)category move,
      // where the new category's naming rule clearly applies.
      let regenerate = Boolean(titleOverride) || categoryChanged || subcategoryChanged;
      if (!regenerate) {
        const currentGenerated = await composeTicketTitle(
          existing.customer_id, existing.instrument_id, naming.template,
          { categoryLabel: namingCategory.label, ticketName: existing.ticket_name || '', categoryKey: namingCategory.key },
        );
        regenerate = currentGenerated === existing.title;
      }
      if (regenerate) {
        const effectiveCustomerId = b.customer_id !== undefined ? (b.customer_id || null) : existing.customer_id;
        const effectiveInstrumentId = b.instrument_id !== undefined
          ? (b.instrument_id || null) : existing.instrument_id;
        const effectiveTicketName = ticketNameOverride !== null ? ticketNameOverride : (existing.ticket_name || '');
        titleOverride = await composeTicketTitle(
          effectiveCustomerId, effectiveInstrumentId, naming.template,
          { categoryLabel: namingCategory.label, ticketName: effectiveTicketName, categoryKey: namingCategory.key },
        ) || titleOverride;
      }
    }
  }

  const updated = await withTransaction(async (client) => {
    // Changing a ticket's category moves it into a different queue — it
    // always joins that queue at the bottom (same rule as a brand-new
    // ticket), rather than keeping a position number that was only ever
    // meaningful in the queue it just left.
    let newCategoryQueuePosition;
    if (resolved.category && resolved.category.key !== existing.category_key) {
      const { rows: catRows } = await client.query(
        `SELECT COALESCE(MAX(category_queue_position), 0) + 10 AS next
           FROM tickets WHERE category_key = $1 AND archived = FALSE`,
        [resolved.category.key],
      );
      newCategoryQueuePosition = catRows[0].next;
    }

    // Same idea, on the instrument-family axis (migration 015) — but the
    // scope key here isn't a direct column, it's derived from
    // instrument_id, so re-homing only makes sense once we know both the
    // old and new instrument's family and can tell whether that actually
    // changed. Swapping to a *different* instrument in the *same* family
    // (rare, but possible) correctly does nothing here — same "no-op
    // unless the effective scope key changes" rule the category branch
    // above follows.
    let newFamilyQueuePosition;
    if (b.instrument_id !== undefined && b.instrument_id !== existing.instrument_id) {
      const [oldFamily, newFamily] = await Promise.all([
        instrumentFamily(client, existing.instrument_id),
        instrumentFamily(client, b.instrument_id || null),
      ]);
      if (newFamily !== oldFamily) {
        newFamilyQueuePosition = newFamily ? await nextFamilyQueuePosition(client, newFamily) : null;
      }
    }

    const { rows } = await client.query(
      `UPDATE tickets SET
         title            = COALESCE($2, title),
         ticket_name      = COALESCE($35, ticket_name),
         category_key     = COALESCE($3, category_key),
         category_label_snapshot = COALESCE($4, category_label_snapshot),
         priority_key     = COALESCE($5, priority_key),
         priority_label_snapshot = COALESCE($6, priority_label_snapshot),
         status_key       = COALESCE($7, status_key),
         status_label_snapshot   = COALESCE($8, status_label_snapshot),
         tech_level_key   = CASE WHEN $9::boolean THEN $10 ELSE tech_level_key END,
         tech_level_label_snapshot = CASE WHEN $9::boolean THEN $11 ELSE tech_level_label_snapshot END,
         subcategory_key  = CASE WHEN $12::boolean THEN $13 ELSE subcategory_key END,
         subcategory_label_snapshot = CASE WHEN $12::boolean THEN $14 ELSE subcategory_label_snapshot END,
         subcategory_other_text     = CASE WHEN $12::boolean THEN $15 ELSE subcategory_other_text END,
         instrument_id    = CASE WHEN $16::boolean THEN $17 ELSE instrument_id END,
         customer_id      = CASE WHEN $18::boolean THEN $19 ELSE customer_id END,
         shop_contact_id  = CASE WHEN $20::boolean THEN $21 ELSE shop_contact_id END,
         -- Legacy: no screen sends notes on PATCH anymore -- notes are
         -- published through routes/ticketNotes.js (migration 061). Left
         -- accepted so an old client doesn't 400.
         notes            = COALESCE($22, notes),
         drop_off_date    = CASE WHEN $39::boolean THEN $23::date ELSE drop_off_date END,
         due_date         = COALESCE($24, due_date),
         multi_instrument = COALESCE($25, multi_instrument),
         vendor_tracks    = COALESCE($26, vendor_tracks),
         qc_required      = COALESCE($27, qc_required),
         archived         = COALESCE($28, archived),
         category_queue_position = CASE WHEN $29::boolean THEN $30 ELSE category_queue_position END,
         family_queue_position   = CASE WHEN $31::boolean THEN $32 ELSE family_queue_position END,
         service_done_notes      = COALESCE($33, service_done_notes),
         service_needed_notes    = COALESCE($34, service_needed_notes),
         progress_percent        = CASE WHEN $37::boolean THEN $38::smallint ELSE progress_percent END,
         flags                   = COALESCE($36::text[], flags)
       WHERE id = $1
       RETURNING *`,
      [
        req.params.id,
        titleOverride,
        resolved.category ? resolved.category.key : null,
        resolved.category ? resolved.category.label : null,
        resolved.priority ? resolved.priority.key : null,
        resolved.priority ? resolved.priority.label : null,
        resolved.status ? resolved.status.key : null,
        resolved.status ? resolved.status.label : null,
        b.tech_level_key !== undefined,
        resolved.techLevel ? resolved.techLevel.key : null,
        resolved.techLevel ? resolved.techLevel.label : null,
        subcategoryChanged,
        subcategoryChanged && resolved.subcategory ? resolved.subcategory.key : null,
        subcategoryChanged && resolved.subcategory ? resolved.subcategory.label : null,
        subcategoryChanged && resolved.subcategory ? (b.subcategory_other_text || null) : null,
        b.instrument_id !== undefined, b.instrument_id || null,
        b.customer_id !== undefined, b.customer_id || null,
        b.shop_contact_id !== undefined, b.shop_contact_id || null,
        b.notes === undefined ? null : b.notes,
        dropOffDate,
        b.due_date === undefined ? null : b.due_date,
        b.multi_instrument === undefined ? null : b.multi_instrument,
        b.vendor_tracks === undefined ? null : JSON.stringify(b.vendor_tracks),
        b.qc_required === undefined ? null : b.qc_required,
        b.archived === undefined ? null : b.archived,
        newCategoryQueuePosition !== undefined, newCategoryQueuePosition ?? null,
        newFamilyQueuePosition !== undefined, newFamilyQueuePosition ?? null,
        b.service_done_notes === undefined ? null : b.service_done_notes,
        b.service_needed_notes === undefined ? null : b.service_needed_notes,
        ticketNameOverride,
        // Migration 103 — the ticket's full flag list when sent (readFlags
        // above), else untouched. (This slot was fast_track before.)
        patchFlags,
        progressTouched, progressPercent,
        dropOffTouched,
      ],
    );

    // Technicians: an explicit (possibly empty) array means "this is the
    // full set now" — diff against who's currently on it rather than
    // touching everyone, so a tech who stays assigned keeps their existing
    // queue position instead of getting bumped to the back of their queue.
    if (b.technician_ids !== undefined) {
      const nextIds = [...new Set(
        (Array.isArray(b.technician_ids) ? b.technician_ids : [])
          .map(Number)
          .filter((n) => Number.isFinite(n)),
      )];
      const { rows: currentRows } = await client.query(
        'SELECT employee_id FROM ticket_technicians WHERE ticket_id = $1', [req.params.id],
      );
      const currentIds = currentRows.map((r) => r.employee_id);
      const toRemove = currentIds.filter((id) => !nextIds.includes(id));
      const toAdd = nextIds.filter((id) => !currentIds.includes(id));

      if (toRemove.length) {
        await client.query(
          'DELETE FROM ticket_technicians WHERE ticket_id = $1 AND employee_id = ANY($2::int[])',
          [req.params.id, toRemove],
        );
      }
      for (const employeeId of toAdd) {
        const { rows: techRows } = await client.query(
          `SELECT COALESCE(MAX(tt.queue_position), 0) + 10 AS next
             FROM ticket_technicians tt
             JOIN tickets t2 ON t2.id = tt.ticket_id
            WHERE tt.employee_id = $1 AND t2.archived = FALSE`,
          [employeeId],
        );
        await client.query(
          `INSERT INTO ticket_technicians (ticket_id, employee_id, queue_position, assigned_by)
           VALUES ($1, $2, $3, $4)`,
          [req.params.id, employeeId, techRows[0].next, req.user.id],
        );
      }
    }

    if (resolved.status) {
      await client.query(
        `INSERT INTO status_change_log
           (ticket_id, old_status, new_status, old_label, new_label, changed_by, note)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          req.params.id,
          existing.status_key, resolved.status.key,
          existing.status_label_snapshot, resolved.status.label,
          req.user.id,
          b.status_note || (statusAutoReset
            ? `Status reset automatically — '${existing.status_label_snapshot}' isn't valid for `
              + `the new category (${resolved.category.label}).`
            : null),
        ],
      );
    }
    // A consignment payout ticket finishing (Done / archived) marks the
    // payout Paid out on its instrument, and reopening it puts it back
    // (migration 090). Same transaction, so the two can't disagree.
    await consignmentPayouts().syncFromTicket(client, existing, rows[0], req.user.id);
    return rows[0];
  });

  res.json(updated);
}));

// ---------------------------------------------------------------------------
// Rename (ticket page -> "Rename" button)
//
// For legacy tickets whose title predates the current naming scheme. PATCH's
// own naming logic deliberately leaves a hand-typed title alone on a
// "suggest" category but regenerates on a "standardize" one, so a manual
// rename can't ride on PATCH (a typed title on a standardized ticket would
// be overwritten with the template). These two routes are explicit instead:
//   GET  /:id/suggested-title   what the naming conventions would call it now
//   POST /:id/rename            { title } sets it exactly; { auto: true }
//                               sets it to the suggested title
// Open to any signed-in user, same as PATCH.
// ---------------------------------------------------------------------------
async function suggestedTitleFor(ticket) {
  const category = await settings.resolve('ticket_category', ticket.category_key);
  const subcategory = ticket.subcategory_key
    ? await settings.resolve('ticket_category', ticket.subcategory_key)
    : null;
  const naming = namingFor(category, subcategory);
  return composeTicketTitle(
    ticket.customer_id, ticket.instrument_id, naming.template,
    { categoryLabel: category.label, ticketName: ticket.ticket_name || '', categoryKey: category.key },
  );
}

router.get('/:id/suggested-title', asyncHandler(async (req, res) => {
  const { rows } = await query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw notFound('Ticket not found');
  res.json({ title: await suggestedTitleFor(rows[0]), current: rows[0].title });
}));

router.post('/:id/rename', asyncHandler(async (req, res) => {
  const b = req.body || {};
  const { rows } = await query('SELECT * FROM tickets WHERE id = $1', [req.params.id]);
  const existing = rows[0];
  if (!existing) throw notFound('Ticket not found');

  let title;
  if (b.auto) {
    title = await suggestedTitleFor(existing);
    if (!title) throw badRequest('Nothing to build a name from -- this ticket has no customer or instrument.');
  } else {
    title = String(b.title || '').trim();
    if (!title) throw badRequest('Title is required');
  }
  if (title.length > 300) throw badRequest('Title is too long (300 characters max)');

  const { rows: updated } = await query(
    'UPDATE tickets SET title = $2 WHERE id = $1 RETURNING id, title',
    [req.params.id, title],
  );
  res.json(updated[0]);
}));

// ---------------------------------------------------------------------------
// Queue reordering — open to any signed-in user (per NOTES.md: this used to
// be admin-only via one-step up/down swaps; the dedicated Queue view
// (frontend QueueView.vue) replaced that with drag-and-drop, which needs a
// "here's the whole new order" call rather than a series of single swaps).
//
// A ticket sits in up to three kinds of queue — its category's, each of its
// assigned techs' own (migration 007, extended to one position per
// assignment in 013), and its instrument's family (migration 015) — so
// every call has to say which queue (and for a tech or family queue,
// whose/which). Status is now *also* required (`status_key`): GET /
// (above) sorts every one of these queues by status first, so QueueView.vue
// only ever lets someone drag within one status section at a time, and
// `ticket_ids` here is just that section's ids, not the whole queue. The
// server re-checks the invariant rather than trusting the client: "current"
// below is scoped to (queue, status_key), so a request can only ever touch
// positions for tickets that are actually in that status — reordering
// across a status boundary is rejected as a mismatch, same as any other
// stale-queue conflict. The client sends the *entire* reordered list of
// ticket ids for that one queue+status; the server checks it's exactly the
// same set of tickets currently there (nobody else added/removed/changed
// the status of one while this was being dragged) and then renumbers
// positions 10, 20, 30... in the given order — a plain reindex, not a
// series of swaps, since drag-and-drop can move something many places in
// one action. Other statuses' position values are never touched.
//
// Migration 065 widened "one status" to "one queue section": statuses that
// share a meta.queue_group (Reservation + Not Started) are one section, so
// `status_key` is expanded to every status in its section and the
// membership check / renumbering covers all of them together.
// ---------------------------------------------------------------------------
router.post('/reorder-queue', asyncHandler(async (req, res) => {
  const { scope } = req.body || {};
  if (scope !== 'category' && scope !== 'tech' && scope !== 'family') {
    throw badRequest("scope must be 'category', 'tech', or 'family'");
  }

  const statusKey = req.body.status_key;
  if (!statusKey) throw badRequest('status_key is required — reordering is scoped to one queue section at a time');
  await settings.resolve('ticket_status', statusKey); // throws if unknown

  // The section status_key belongs to (migration 065): itself, plus every
  // status sharing its meta.queue_group — e.g. Reservation + Not Started
  // reorder as one list. Callers still just send the dragged ticket's own
  // status; the expansion lives here so the client can't drift from the
  // server's idea of what a section is.
  const { rows: sectionRows } = await query(
    `SELECT g.key FROM settings s
       JOIN settings g ON g.category = 'ticket_status'
                      AND (g.key = s.key
                           OR ${QUEUE_GROUP_OF('g')} = ${QUEUE_GROUP_OF('s')})
      WHERE s.category = 'ticket_status' AND s.key = $1`,
    [statusKey],
  );
  const sectionKeys = sectionRows.map((r) => r.key);

  const ticketIds = [...new Set(
    (Array.isArray(req.body.ticket_ids) ? req.body.ticket_ids : [])
      .map(Number)
      .filter((n) => Number.isFinite(n)),
  )];
  if (!ticketIds.length) throw badRequest('ticket_ids is required');

  // Both branches follow the same shape: look up who's *actually* in this
  // queue's status section right now, refuse if that doesn't match what the
  // client thinks it's reordering (stale view — someone else changed the
  // queue, or the status, mid-drag), then write positions 10/20/30... in
  // the client's given order. Scoping "current" to status_key means a
  // client can never smuggle a cross-status reorder through this endpoint,
  // even if it tried — the mismatch check catches it the same way it
  // catches any other stale queue.
  const mismatchError = () => badRequest(
    "That queue's status section has changed since it was loaded — someone else likely added, "
    + 'removed, reassigned, or changed the status of a ticket. Reload the queue and try again.',
  );

  if (scope === 'category') {
    const categoryKey = req.body.category_key;
    if (!categoryKey) throw badRequest('category_key is required for scope=category');
    await settings.resolve('ticket_category', categoryKey); // throws if unknown

    await withTransaction(async (client) => {
      const { rows: current } = await client.query(
        'SELECT id FROM tickets WHERE category_key = $1 AND status_key = ANY($2) AND archived = FALSE',
        [categoryKey, sectionKeys],
      );
      const currentIds = new Set(current.map((r) => r.id));
      if (currentIds.size !== ticketIds.length || ticketIds.some((id) => !currentIds.has(id))) {
        throw mismatchError();
      }
      for (let i = 0; i < ticketIds.length; i += 1) {
        await client.query(
          'UPDATE tickets SET category_queue_position = $1 WHERE id = $2',
          [(i + 1) * 10, ticketIds[i]],
        );
      }
    });
  } else if (scope === 'tech') {
    const employeeId = Number(req.body.employee_id);
    if (!Number.isFinite(employeeId)) throw badRequest('employee_id is required for scope=tech');
    const { rows: empRows } = await query('SELECT id FROM employees WHERE id = $1', [employeeId]);
    if (!empRows[0]) throw notFound('Technician not found');

    await withTransaction(async (client) => {
      const { rows: current } = await client.query(
        `SELECT tt.ticket_id AS id FROM ticket_technicians tt
           JOIN tickets t2 ON t2.id = tt.ticket_id
          WHERE tt.employee_id = $1 AND t2.status_key = ANY($2) AND t2.archived = FALSE`,
        [employeeId, sectionKeys],
      );
      const currentIds = new Set(current.map((r) => r.id));
      if (currentIds.size !== ticketIds.length || ticketIds.some((id) => !currentIds.has(id))) {
        throw mismatchError();
      }
      for (let i = 0; i < ticketIds.length; i += 1) {
        await client.query(
          'UPDATE ticket_technicians SET queue_position = $1 WHERE ticket_id = $2 AND employee_id = $3',
          [(i + 1) * 10, ticketIds[i], employeeId],
        );
      }
    });
  } else {
    const family = req.body.family;
    if (!family || !FAMILIES.includes(family)) {
      throw badRequest(`family must be one of: ${FAMILIES.join(', ')}`);
    }

    await withTransaction(async (client) => {
      const { rows: current } = await client.query(
        `SELECT t2.id FROM tickets t2 JOIN instruments i2 ON i2.id = t2.instrument_id
          WHERE i2.family = $1 AND t2.status_key = ANY($2) AND t2.archived = FALSE`,
        [family, sectionKeys],
      );
      const currentIds = new Set(current.map((r) => r.id));
      if (currentIds.size !== ticketIds.length || ticketIds.some((id) => !currentIds.has(id))) {
        throw mismatchError();
      }
      for (let i = 0; i < ticketIds.length; i += 1) {
        await client.query(
          'UPDATE tickets SET family_queue_position = $1 WHERE id = $2',
          [(i + 1) * 10, ticketIds[i]],
        );
      }
    });
  }

  res.json({
    scope, status_key: statusKey, section_status_keys: sectionKeys, reordered: ticketIds.length,
  });
}));

// ---------------------------------------------------------------------------
// "Create shipping ticket" — spins up a linked ticket in the Shipping
// category for this ticket's instrument, plus its shipments record (PLAN §7:
// deeper packing jobs get "own ticket type, reuses the existing... Shipping
// Checklist pattern"). Both are created in one transaction so a failure
// partway through can't leave a shipping ticket with no shipment behind it,
// same principle as routes/purchases.js's instrument+ticket+purchase insert.
// ---------------------------------------------------------------------------
router.post('/:id/create-shipping-ticket', asyncHandler(async (req, res) => {
  const { rows } = await query(`${TICKET_SELECT} WHERE t.id = $1`, [req.params.id]);
  const source = rows[0];
  if (!source) throw notFound('Ticket not found');
  if (!source.instrument_id) throw badRequest('This ticket has no instrument to ship');

  // is_shipping (migration 028) is what makes this a stripped-down
  // pack-and-send ticket now, not its category — see PREFERRED_SHIPPING_
  // CATEGORY_KEY's comment above and migration 028/029's headers for why
  // the old dedicated 'shipping' category couldn't just keep doing this.
  const categoryKey = await settings.defaultKeyPreferring('ticket_category', PREFERRED_SHIPPING_CATEGORY_KEY);
  // Filed under the "Shipping" sub-category when it exists (migration 062)
  // so it's named like any other shipping ticket:
  // "Shipping: Rhodes Mark I - Joe Biden".
  const subcategoryKey = await activeSubcategoryKey(categoryKey, SHIPPING_SUBCATEGORY_KEY);
  const resolved = await resolveNewTicketFields({
    category_key: categoryKey,
    subcategory_key: subcategoryKey,
    priority_key: await settings.defaultKeyPreferring('priority_tier', PREFERRED_SHIPPING_PRIORITY_KEY),
    is_shipping: true,
  });

  const whatShips = [FAMILY_LABELS[source.instrument_family] || source.instrument_family,
    modelLeaf(source.instrument_model)].filter(Boolean).join(' ');
  const naming = namingFor(resolved.category, resolved.subcategory);
  const title = (naming.mode === 'standardize' && await composeTicketTitle(
    source.customer_id, source.instrument_id, naming.template,
    { categoryLabel: resolved.category.label, ticketName: whatShips },
  )) || `Ship — ${whatShips}`;
  const notes = `Ship this instrument${source.customer_name ? ` to ${source.customer_name}` : ''}. `
    + `Created from ticket #${source.id} — "${source.title}".`;

  const created = await withTransaction(async (client) => {
    const ticket = await insertTicketRow(
      client,
      {
        title,
        ticket_name: whatShips || null,
        notes,
        instrument_id: source.instrument_id,
        customer_id: source.customer_id,
        source_ticket_id: source.id,
        is_shipping: true,
      },
      resolved,
      req.user.id,
    );
    const shipment = await createShipment(client, { ticketId: ticket.id });
    return { ...ticket, shipments: [shipment] };
  });

  res.status(201).json(created);
}));

// Permanent delete -- meant for errors and duplicates only, so it is admin-
// only and the ticket must already be archived (archive is the normal "done
// with this" path; this is the second, deliberate step). Hours, estimates,
// QC, attachments, notes, tasks etc. go with it (their FKs CASCADE);
// sub-tickets and shipment/quote links just lose their link. A ticket with a
// sent/paid invoice or one that exists in Xero is refused: that's a real
// financial record, void it in Xero rather than losing it here.
router.delete('/:id', asyncHandler(async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin only' });
  const { rows } = await query('SELECT archived FROM tickets WHERE id = $1', [req.params.id]);
  if (!rows[0]) throw notFound('Ticket not found');
  if (!rows[0].archived) throw conflict('Archive this ticket first -- only archived tickets can be deleted.');
  const { rows: inv } = await query(
    `SELECT count(*)::int AS n FROM invoices
      WHERE ticket_id = $1 AND (xero_invoice_id IS NOT NULL OR status IN ('sent', 'paid'))`,
    [req.params.id],
  );
  if (inv[0].n) {
    throw conflict("Can't delete: this ticket has an invoice that was sent, paid, or created in Xero.");
  }
  await query('DELETE FROM tickets WHERE id = $1', [req.params.id]);
  return res.json({ deleted: true });
}));

module.exports = router;
// Attached to the router export rather than module-level named exports, so
// `require('./tickets')` still works unchanged as the mounted route in
// index.js, and routes/purchases.js can additionally pull these two off it.
module.exports.resolveNewTicketFields = resolveNewTicketFields;
module.exports.insertTicketRow = insertTicketRow;
// N10: quotes.js's createTicketsForEstimate reuses this exact function
// so an estimate-originated ticket's title matches every other path.
module.exports.composeTicketTitle = composeTicketTitle;
module.exports.renderNamingTemplate = renderNamingTemplate;
module.exports.namingFor = namingFor;
module.exports.activeSubcategoryKey = activeSubcategoryKey;
module.exports.SHOPIFY_SUBCATEGORY_KEY = SHOPIFY_SUBCATEGORY_KEY;
