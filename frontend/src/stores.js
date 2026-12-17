import { defineStore } from 'pinia';
import api from './api';
import { DEFAULT_NAMING_TEMPLATE, namingModeOf } from './ticketNaming';

export const useAuth = defineStore('auth', {
  state: () => ({ user: null, ready: false }),
  getters: {
    isAdmin: (s) => s.user?.role === 'admin',
    isSenior: (s) => s.user?.role === 'admin' || s.user?.role === 'senior',
    signedIn: (s) => !!s.user,
  },
  actions: {
    async load() {
      try {
        const { user } = await api.get('/auth/me');
        this.user = user;
      } catch {
        this.user = null;
      } finally {
        this.ready = true;
      }
    },
    async login(email, password) {
      const { user } = await api.post('/auth/login', { email, password });
      this.user = user;
      return user;
    },
    async logout() {
      await api.post('/auth/logout');
      this.user = null;
    },
    /** Switch the active identity on this browser (kiosk mode) without a full re-login. */
    async switchTo(employeeId, pin) {
      const { user } = await api.post('/auth/switch', { employee_id: employeeId, pin });
      this.user = user;
      // /auth/switch only returns the basics; re-read /me so per-person
      // settings (dashboard Parts card, show-all default) follow the switch.
      await this.load();
      return this.user;
    },
    /** Save one of your own viewing preferences (PATCH /auth/preferences). */
    async setPreference(field, value) {
      const saved = await api.patch('/auth/preferences', { [field]: value });
      this.user = { ...this.user, ...saved };
    },
    /** Set/replace the 4-digit PIN used to switch *into* this account from kiosk mode. */
    async setPin(currentPassword, pin) {
      await api.post('/auth/pin', { current_password: currentPassword, pin });
    },
  },
});

/**
 * Settings (§8) are loaded once and cached — nearly every view needs the enum
 * labels, and they change rarely.
 */
export const useSettings = defineStore('settings', {
  state: () => ({ data: {}, loaded: false }),
  getters: {
    statuses: (s) => s.data.ticket_status || [],
    categories: (s) => s.data.ticket_category || [],
    // Queue page's "By category" picker (QueueView.vue) — narrowed to
    // categories an admin hasn't opted out of via Settings -> Ticket
    // categories' "Queue picker" column (meta.hide_from_category_queue).
    // The idea: categories tied to a specific instrument (Servicing,
    // Inventory Restorations) are better browsed "By instrument family,"
    // so this lets an admin leave just the catch-all categories (Shipping,
    // Daily To-Do's, ...) as their own pickable queue. Absent/false meta
    // means "shown," same default-is-permissive convention as
    // shipButtonAllowed below, so nothing changes until an admin opts a
    // category out.
    categoriesForQueuePicker: (s) => (s.data.ticket_category || [])
      .filter((r) => !r.retired && !r.meta?.hide_from_category_queue),
    // Inventory audit (migration 077): while active, the Inventory page
    // shows audit checkboxes and flags unaudited rows. Ended from
    // Settings -> Inventory audit. Missing row = no audit.
    inventoryAudit: (s) => (s.data.shop_config || []).find((r) => r.key === 'inventory_audit') || null,
    inventoryAuditActive: (s) => !!(s.data.shop_config || [])
      .find((r) => r.key === 'inventory_audit')?.meta?.active,
    // Families whose audit is finished and retired (Dec 2026) -- no
    // checkbox or highlight for them while the rest of the audit runs.
    inventoryAuditRetired: (s) => (s.data.shop_config || [])
      .find((r) => r.key === 'inventory_audit')?.meta?.retired_families || [],
    // True while the audit runs and this family hasn't been retired.
    auditingFamily: (s) => (family) => {
      const m = (s.data.shop_config || []).find((r) => r.key === 'inventory_audit')?.meta;
      return !!m?.active && !(m.retired_families || []).includes(family);
    },
    // Settings -> Shop configuration -> "New tickets start at" (migration
    // 079): the status key a new ticket starts at when its category doesn't
    // name its own. '' = no setting, i.e. fall back to the first status.
    defaultTicketStatusKey: (s) => {
      const v = (s.data.shop_config || []).find((r) => r.key === 'default_ticket_status')?.meta?.value;
      return typeof v === 'string' ? v : '';
    },
    priorities: (s) => s.data.priority_tier || [],
    techLevels: (s) => s.data.tech_level || [],
    active: (s) => (category) => (s.data[category] || []).filter((r) => !r.retired),
    // N2a: a category can now nest one level (settings.meta.parent_key) —
    // these split an active() list into the top level and a given parent's
    // children, for any two-level picker to consume (N2c's category
    // buttons, N3's SideQuests tree) rather of each inventing its own
    // parent/child split over the flat active() list.
    topLevel: (s) => (category) => (s.data[category] || [])
      .filter((r) => !r.retired && !r.meta?.parent_key),
    childrenOf: (s) => (category, parentKey) => (s.data[category] || [])
      .filter((r) => !r.retired && r.meta?.parent_key === parentKey),
    // Ticket statuses, narrowed to whichever ones a given ticket_category is
    // allowed to use (meta.excluded_categories — empty/absent means every
    // category, e.g. Not Started/In Progress/Done; Shipping's the first
    // category that's actually restricted). A denylist
    // rather than an allowlist so a category added later in Settings
    // automatically keeps every status that hasn't specifically excluded
    // it (N4a — see backend/src/services/settings.js's
    // statusAppliesToCategory, which this mirrors).
    // is_shipping (migration 028) narrows this further for shipping
    // sub-tickets — see backend/src/services/settings.js's
    // statusAppliesToCategory, which this mirrors. Optional/defaulted so
    // every other call site (which has no is_shipping to pass) keeps
    // working unchanged.
    statusesForCategory: (s) => (categoryKey, isShipping = false) => (s.data.ticket_status || [])
      .filter((r) => {
        if (r.retired) return false;
        const excluded = r.meta?.excluded_categories;
        if (Array.isArray(excluded) && excluded.includes(categoryKey)) return false;
        if (isShipping && r.meta?.excluded_for_shipping) return false;
        return true;
      }),
    labelFor: (s) => (category, key) => (s.data[category] || []).find((r) => r.key === key)?.label || key,
    colorFor: (s) => (key) => (s.data.ticket_status || []).find((r) => r.key === key)?.meta?.color || 'slate',
    // Ticket flags (migration 103) -- Lite, Custom Shop, Follow Up, plus
    // whatever's added in Settings -> Tickets -> Flags. Only active ones are
    // offered as checkboxes / filters or shown as tags; a ticket keeps a
    // retired flag in tickets.flags, it just isn't shown.
    activeFlags: (s) => (s.data.ticket_flag || []).filter((r) => !r.retired),
    // A ticket's flags as active settings rows, in Settings order.
    flagsOf: (s) => (keys) => (s.data.ticket_flag || [])
      .filter((r) => !r.retired && (keys || []).includes(r.key)),
    // Whether a ticket sitting in this status should have its tasks show
    // up on anyone's dashboard (Settings -> Ticket statuses' "Unlocks
    // tasks" checkbox, meta.unlocks_tasks — migration 022). Admin-configurable
    // per status rather than a hardcoded key,
    // same reasoning as every other status-driven behavior here.
    unlocksTasks: (s) => (key) => !!(s.data.ticket_status || []).find((r) => r.key === key)?.meta?.unlocks_tasks,
    // Dashboard's "Priority & To-Do's" card excludes tickets
    // that already reached a terminal status (meta.terminal, e.g. 'done') --
    // a finished job carrying an urgent priority or the daily_todo category
    // is done, not outstanding, so it shouldn't linger there just because
    // nothing ever archived it.
    isTerminalStatus: (s) => (key) => !!(s.data.ticket_status || []).find((r) => r.key === key)?.meta?.terminal,
    // TicketSubTickets.vue's "Ship this instrument" quick-action — a
    // Settings -> Ticket categories toggle per category (meta.hide_ship_button),
    // e.g. a Shipping-category ticket has no business offering to spin off
    // *another* shipping ticket. Absent/false meta means "shown," same
    // default-is-permissive convention as excluded_categories above, so
    // every category already behaves exactly as it does today until an
    // admin explicitly turns one off.
    shipButtonAllowed: (s) => (categoryKey) => (
      !(s.data.ticket_category || []).find((r) => r.key === categoryKey)?.meta?.hide_ship_button
    ),
    // TicketDetailView.vue's Service Log + "Service needed" box (migration
    // 064; formerly the "Status notes" Service done / Service needed pair)
    // — another Settings -> Ticket categories per-category toggle,
    // same meta-on-the-category-row mechanism as shipButtonAllowed just
    // above, but opposite default: a brand-new field starts OFF everywhere
    // until an admin opts a category in, rather than starting on and being
    // opted out.
    statusNotesAllowed: (s) => (categoryKey) => (
      !!(s.data.ticket_category || []).find((r) => r.key === categoryKey)?.meta?.show_status_notes
    ),
    // TicketDetailView.vue's "Customer progress update" card — a category
    // like Housekeeping has no customer to send one to. Same meta-on-the-
    // category-row mechanism and same default-permissive convention as
    // shipButtonAllowed above (migration 041 opts Housekeeping out, key
    // renamed hide_status_report -> hide_progress_update by migration 046;
    // Shipping is handled separately via the ticket's own is_shipping
    // flag, checked alongside this in TicketDetailView.vue, since Orders &
    // Shipping also carries real orders that should keep their update).
    progressUpdateAllowed: (s) => (categoryKey) => (
      !(s.data.ticket_category || []).find((r) => r.key === categoryKey)?.meta?.hide_progress_update
    ),
    // TicketDetailView.vue's QC panel (TicketQc.vue) — a category like
    // Daily To-Do's or Housekeeping has no instrument going through a
    // quality-control pass at all, so there's nothing for that panel to
    // ever do there. Same meta-on-the-category-row mechanism and same
    // default-permissive convention as shipButtonAllowed/
    // progressUpdateAllowed above (absent/false meta = shown) — an admin
    // opts specific categories out from Settings -> Ticket categories'
    // "QC" column rather than this defaulting to hidden everywhere.
    qcAllowed: (s) => (categoryKey) => (
      !(s.data.ticket_category || []).find((r) => r.key === categoryKey)?.meta?.hide_qc
    ),
    // NewTicketForm.vue's title field (Settings -> Ticket naming). A
    // category with no naming_template set yet (e.g. one added after
    // migration 056 seeded every existing row) falls back to the same
    // DEFAULT_NAMING_TEMPLATE the backend renders from, so a brand-new
    // category previews and behaves identically until someone edits it.
    // Migration 062: the template/mode that names a ticket -- its
    // sub-category's when that sub-category has a template of its own
    // (Orders & Shipping -> Shipping / Shopify / uShip), otherwise its
    // top-level category's. Mirrors routes/tickets.js's namingFor.
    namingFor: (s) => (categoryKey, subcategoryKey = '') => {
      const rows = s.data.ticket_category || [];
      const sub = subcategoryKey ? rows.find((r) => r.key === subcategoryKey) : null;
      const source = sub?.meta?.naming_template ? sub : rows.find((r) => r.key === categoryKey);
      const meta = source?.meta || {};
      return {
        template: meta.naming_template || DEFAULT_NAMING_TEMPLATE,
        mode: namingModeOf(meta),
        nameLabel: meta.naming_name_label || 'Name',
        nameFromInstrument: !!meta.naming_name_from_instrument,
      };
    },
    // Older single-argument getters, kept for any caller that doesn't
    // care about sub-categories.
    namingTemplateFor() { return (categoryKey, subcategoryKey) => this.namingFor(categoryKey, subcategoryKey).template; },
    namingEnforced() {
      return (categoryKey, subcategoryKey) => this.namingFor(categoryKey, subcategoryKey).mode === 'standardize';
    },
    namingTemplateUsesTicketName() {
      return (categoryKey, subcategoryKey) => /\{ticket_name\}/.test(this.namingFor(categoryKey, subcategoryKey).template);
    },
    // DashboardView.vue's "My tasks" — a priority tier flagged this way
    // (Settings -> Priority tiers' "Highlight in tasks" column) gets its
    // tasks pulled into their own separate box below the regular list
    // instead of just sorting to the top of it, to make that priority
    // level's work impossible to miss. Off by default, same opt-in
    // convention as statusNotesAllowed (migration 042 flags Expedited /
    // SOS on as the one sensible starting example).
    // Queue page split view (migration 063, Settings -> Queue split view):
    // the ordered status keys that render in the right-hand column instead
    // of the main list. Retired/deleted statuses are dropped here rather
    // than refused at save time, so retiring a status never breaks the
    // setting — it just stops appearing. Empty = no split.
    // Queue sections (migration 065): statuses sharing a meta.queue_group
    // (Reservation + Not Started by default) render as one Queue box and
    // reorder as one list. Mirrors routes/tickets.js's SECTION_KEY exactly
    // -- the backend hands the same key back on every ticket as
    // `queue_section`; this is for places that start from a status key
    // instead (the split view's right column). Ungrouped -> the status key.
    queueSectionOf: (s) => (statusKey) => {
      const row = (s.data.ticket_status || []).find((r) => r.key === statusKey);
      const group = String(row?.meta?.queue_group ?? '').trim().toLowerCase();
      return group ? `group:${group}` : statusKey;
    },
    // The status a section is named and colored after: its highest
    // sort_order member, live statuses first (same as the backend's `sec`).
    queueSectionLead: (s) => (sectionKey) => {
      const rows = s.data.ticket_status || [];
      if (!String(sectionKey).startsWith('group:')) return rows.find((r) => r.key === sectionKey) || null;
      const group = String(sectionKey).slice('group:'.length);
      const members = rows.filter((r) => String(r.meta?.queue_group ?? '').trim().toLowerCase() === group);
      members.sort((a, b) => (Number(!!a.retired) - Number(!!b.retired)) || (b.sort_order - a.sort_order) || (a.id - b.id));
      return members[0] || null;
    },
    queueSideStatuses: (s) => {
      const row = (s.data.shop_config || []).find((r) => r.key === 'queue_split_view');
      const keys = Array.isArray(row?.meta?.value) ? row.meta.value : [];
      const live = new Set((s.data.ticket_status || []).filter((r) => !r.retired).map((r) => r.key));
      return keys.filter((k) => live.has(k));
    },
    highlightTasksForPriority: (s) => (priorityKey) => (
      !!(s.data.priority_tier || []).find((r) => r.key === priorityKey)?.meta?.highlight_in_tasks
    ),
    // Queue page priority flag (migration 080, Settings -> Priority tiers'
    // "Queue flag" column): a tag beside the title, like Lite's.
    priorityFlagged: (s) => (priorityKey) => (
      !!(s.data.priority_tier || []).find((r) => r.key === priorityKey)?.meta?.queue_flag
    ),
    // Queue's lightning-bolt priority column, the way mail apps show
    // importance with "!": the lowest active tier gets one bolt and the
    // highest gets as many as there are active tiers. Tiers sort lowest
    // sort_order = most urgent, so a tier's bolts = how many active tiers
    // sit at or below it. Counting this way (rather than by index) also
    // gives a sensible number for a retired tier still on old tickets.
    // 0 = unknown/blank priority, which renders nothing.
    priorityBoltMax: (s) => (s.data.priority_tier || []).filter((r) => !r.retired).length,
    priorityBolts: (s) => (priorityKey) => {
      const rows = s.data.priority_tier || [];
      const tier = rows.find((r) => r.key === priorityKey);
      if (!tier) return 0;
      const n = rows.filter((r) => !r.retired && r.sort_order >= tier.sort_order).length;
      return Math.max(n, 1);
    },
  },
  actions: {
    async load(force = false) {
      if (this.loaded && !force) return;
      this.data = await api.get('/settings');
      this.loaded = true;
    },
  },
});

// Instrument family keys retired by migration 083 ('organ' and 'other' are
// one family now, Kombo+). Old bookmarks and shared links still carry them
// in ?family= / ?instrument_family=, so pages that read a family from the
// URL pass it through this first.
const RETIRED_FAMILIES = { organ: 'kombo', other: 'kombo' };
export const canonicalFamily = (key) => RETIRED_FAMILIES[key] || key;

export const useRefData = defineStore('refdata', {
  state: () => ({ employees: [], families: [], familyLabels: {}, attributes: [], loaded: false }),
  actions: {
    async load(force = false) {
      if (this.loaded && !force) return;
      const [employees, families, familyLabels, attributes] = await Promise.all([
        api.get('/employees'),
        api.get('/instruments/families'),
        api.get('/instruments/family-labels'),
        api.get('/instruments/attributes'),
      ]);
      this.employees = employees;
      this.families = families;
      this.familyLabels = familyLabels;
      // Instrument attributes -- Mark, suitcase amp, ... (migration 089);
      // see instrumentAttrs.js.
      this.attributes = attributes;
      this.loaded = true;
    },
    // N7 (boss-list scope, scaffold): falls back to the raw key so callers
    // never have to guard against familyLabels still being empty (e.g. a
    // component that renders before load() resolves).
    familyLabel(key) {
      return this.familyLabels[key] || key;
    },

  },
});


const KIOSK_STORAGE_KEY = 'cepco_kiosk_mode';
const IDLE_MS = 5 * 60 * 1000; // 5 minutes of inactivity before the picker shows

// Plain module-level (non-reactive) timer bookkeeping — a setTimeout handle
// and a throttle timestamp have no business being Vue-reactive state.
let idleTimer = null;
let lastActivityAt = 0;

/**
 * Kiosk ("shared computer") mode — a per-*browser* preference, not a
 * shop-wide setting. Deliberately localStorage-only:
 * it describes this device, not this account, so it survives sign-out/
 * sign-in and doesn't follow a staff member to their own laptop.
 */
export const useKiosk = defineStore('kiosk', {
  state: () => ({
    enabled: typeof localStorage !== 'undefined' && localStorage.getItem(KIOSK_STORAGE_KEY) === '1',
    locked: false,
  }),
  actions: {
    setEnabled(value) {
      this.enabled = !!value;
      localStorage.setItem(KIOSK_STORAGE_KEY, this.enabled ? '1' : '0');
      if (this.enabled) this.armTimer();
      else this.disarmTimer();
    },
    lock() {
      this.disarmTimer();
      this.locked = true;
    },
    unlock() {
      this.locked = false;
      this.armTimer();
    },
    /** Call on any real user interaction. Cheap to call often — throttled internally. */
    recordActivity() {
      if (!this.enabled || this.locked) return;
      const now = Date.now();
      if (now - lastActivityAt < 1000) return;
      lastActivityAt = now;
      this.armTimer();
    },
    armTimer() {
      this.disarmTimer();
      if (!this.enabled) return;
      idleTimer = setTimeout(() => { this.locked = true; }, IDLE_MS);
    },
    disarmTimer() {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    },
    /** Called on sign-out — no active session means nothing to idle-lock. */
    reset() {
      this.disarmTimer();
      this.locked = false;
    },
  },
});
