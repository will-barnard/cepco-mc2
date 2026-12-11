<script setup>
/**
 * New-ticket form -- the "New Ticket" tab of the consolidated "+ New" page
 * (NewView.vue), which replaced the old standalone /tickets/new route
 * (still reachable: router.js redirects it here) as part of folding
 * ticket/task/parts-order creation into one page. Lives as its
 * own component rather than inline in NewView.vue purely because of size
 * -- nothing here assumes a particular parent, so it takes no props.
 */
import { ref, computed, onMounted, watch, nextTick } from 'vue';
import { useRouter, useRoute, RouterLink } from 'vue-router';
import api from '../api';
import { useSettings, useRefData } from '../stores';
import {
  renderNamingTemplate, templateUsesToken, renderPrefill, prefillPrefix, instrumentShortName,
} from '../ticketNaming';
import TechnicianPicker from '../components/TechnicianPicker.vue';
import InstrumentModelPicker from '../components/InstrumentModelPicker.vue';
import CustomerSearchSelect from '../components/CustomerSearchSelect.vue';
import AddressFields from '../components/AddressFields.vue';
import { CUSTOMER_SOURCES, blankAddress } from '../customerSources';
import DraftNotice from './DraftNotice.vue';
import VendorSelect from './VendorSelect.vue';
import { sourcePayload, isOther } from '../partsVendors';
import { useDraft } from '../drafts';

// Shop-local "today" (the shop is in Chicago) as YYYY-MM-DD -- same
// helper DashboardView/RentalCalendarView use, so a ticket opened late in
// the evening doesn't default to tomorrow's UTC date.
const shopToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());

const router = useRouter();
const route = useRoute();
const settings = useSettings();
const refData = useRefData();

// CustomerSearchSelect (type-ahead, see components/CustomerSearchSelect.vue)
// doesn't hold onto a full customer list, so the currently-picked row is
// kept here instead of re-derived by searching one (autoTitlePreview
// below needs its name).
const selectedCustomer = ref(null);
const instruments = ref([]);
const error = ref('');
const busy = ref(false);
// N9: set once the primary ticket is actually created, so a partial
// failure creating one of its sibling instruments/tickets (below) can
// still point the user at the ticket that *did* get made, rather than
// stranding them on a form that looks like nothing happened.
const createdTicketId = ref(null);

// Vendor Orders (bottom-of-form disclosure) -- an optional supplies order,
// named after this ticket, created right after it via the same
// parts_orders/parts_order_tickets link TicketVendorOrders.vue's ticket-page
// box reads (GET /parts?ticket_id=). Vendor is deliberately the only
// "category" here -- parts_orders already had vendor_id/
// vendor_other, so nothing new was needed for it. '__other__' is the same
// vendor-picker sentinel PartsOrdersPanel.vue uses, resolved into
// vendor_other (free text) at submit time.
const vendorOrdersOpen = ref(false);
const vendorOrders = ref({
  vendor_id: '', vendor_other: '', quantity: '', notes: '',
});
function resetVendorOrders() {
  vendorOrders.value = { vendor_id: '', vendor_other: '', quantity: '', notes: '' };
}

// Family -> default technician ids (Settings -> Default instrument
// assignments). Pre-fills the picker below the moment an instrument type
// is chosen; still just a starting point, edited same as any other field.
const defaultTechsByFamily = ref({});

// category_key/priority_key start blank and are filled in on mount from
// whatever's actually active in Settings (see onMounted below) — hardcoding
// either here would silently break new-ticket creation the moment it gets
// retired (N4a). Both actually did retire, per the boss list's category/
// priority reshuffle (N2b/N4b) — 'servicing' is now 'repairs_restoration'
// and 'standard_setup' is now 'standard_priority', below.
const form = ref({
  title: '',
  category_key: '',
  // N2c/N2a: a category can nest one level (SideQuests' Hunt/R&D/Outreach/
  // Other, Repairs & Restoration's Custom Shop/Inventory Restorations).
  // subcategory_other_text only applies to a child
  // flagged meta.allow_free_text (SideQuests' "Other").
  subcategory_key: '',
  subcategory_other_text: '',
  priority_key: '',
  // Ticket flags (migration 103): checkboxes beside Priority, one per
  // active flag in Settings -> Tickets -> Flags (Lite, Custom Shop, ...).
  // Carried onto sibling tickets like priority is.
  flags: [],
  status_key: '',
  customer_id: '',
  instrument_id: '',
  technician_ids: [],
  // Published as the ticket's first note (ticket_notes, migration 061) --
  // see routes/tickets.js's insertTicketRow. Not a live-edited field
  // anymore once the ticket exists.
  notes: '',
  // "Date of Order/Queue" -- still the drop_off_date column underneath
  // (the Queue page sorts by it); defaults to today since most tickets
  // are opened the day the job comes in.
  drop_off_date: shopToday,
  due_date: '',
  multi_instrument: false,
  // QC is assumed for every repair now (shop feedback, Sep 2026) -- no
  // checkbox to opt out. Only a shipping ticket turns it off, below.
  qc_required: true,
  // Every Orders & Shipping ticket is a shipping/logistics job now — no
  // checkbox to ask — so this is only ever meaningful once
  // isShippingCategory (below) is true. Lets a ticket for an *inbound*
  // shipment (nothing serviced here yet, so no existing ticket to "Ship
  // this instrument" from) carry a destination the same as one spun off
  // that way.
  shipping_contact_info: '',
  // Migration 069: which way the shipment is headed. Outbound is what every
  // shipping ticket was before this existed, so it stays the default; the
  // inbound case is the one this form's comment above describes.
  shipping_direction: 'outbound',
  // Naming panel (migration 057): the {ticket_name} slot a Standardize
  // category's template can fold in alongside {category} -- e.g.
  // "Housekeeping: Mop the floors". Only shown/used when usesTicketName
  // below says the current category's template actually references it;
  // harmless to submit blank otherwise.
  ticket_name: '',
});

// True exactly when this ticket will land as an is_shipping ticket —
// mirrors the backend's own POST /tickets rule (routes/tickets.js) one
// to one, now that the category *is* the whole decision.
const isShippingCategory = computed(() => form.value.category_key === 'orders_shipping');

// N2c: category buttons instead of a dropdown, same row-of-buttons pattern
// QueueView.vue already uses for its instrument-type/category pickers.
// Picking a new top-level category clears any previously-chosen
// sub-category — a Custom Shop pick under Repairs & Restoration has no
// business surviving a switch to Housekeeping (mirrors the backend's own
// "re-home or clear" rule for an existing ticket's category change, see
// resolveSubcategory()/PATCH in routes/tickets.js).
function pickCategory(key) {
  form.value.category_key = key;
  form.value.subcategory_key = '';
  form.value.subcategory_other_text = '';
  if (key === 'orders_shipping') {
    // qc_required is meaningless once is_shipping hides the whole QC/
    // Invoicing story — keep the stored value honest rather than leaving
    // a stale `true` sitting unused.
    form.value.qc_required = false;
  } else {
    // ...and back on for everything else: there's no checkbox anymore
    // (QC is assumed for every repair), so switching away from Orders &
    // Shipping is the only thing that could have turned it off.
    form.value.qc_required = true;
    // The contact-info field only ever shows under Orders & Shipping
    // (below) — clear it on the way out so switching categories and back
    // doesn't leave a stale destination the user never actually confirmed
    // under the new category.
    form.value.shipping_contact_info = '';
    form.value.shipping_direction = 'outbound';
  }
}

// Status options are category- and is_shipping-aware (mirrors
// TicketDetailView.vue's own edit dropdown and services/settings.js's
// statusAppliesToCategory) — a plain unfiltered list here let someone pick
// e.g. "QC" for a Daily To-Do's or a shipping-flagged ticket, which would
// then fail at submit() with a 400 the form never explained.
const statusOptions = computed(
  () => settings.statusesForCategory(form.value.category_key, isShippingCategory.value),
);
// Mirrors services/settings.js's defaultStatusForCategory() exactly: a
// category can name its own preferred starting status
// (ticket_category.meta.default_status_key, migration 051 — e.g. Daily
// To-Do's starts at 'in_progress' so its auto-created task is immediately
// visible on "My tasks" instead of sitting invisible on Reservation), and
// a shipping ticket prefers 'in_progress' directly regardless of category
// override (is_shipping is per-ticket, not per-category — see the same
// reasoning in defaultStatusForCategory's own comment). This form always
// submits an explicit status_key (the <select> below is bound to it), so
// neither of the backend's own fallbacks ever actually runs for a
// manually-created ticket — they only kick in for callers that omit
// status_key entirely (the recurring-ticket scheduler, quote conversion).
// Without mirroring both here, a Daily To-Do or shipping ticket created
// by hand would keep landing back on whatever sorts first (Reservation/
// Not Started), silently undoing the override. Falls back to "first
// applicable status" (statusOptions.value[0]) exactly like the backend
// does when there's no override, or the override doesn't apply to this
// category/is_shipping combination.
const defaultStatusKey = computed(() => {
  const category = settings.categories.find((c) => c.key === form.value.category_key);
  const preferredKey = category?.meta?.default_status_key;
  if (preferredKey && statusOptions.value.some((s) => s.key === preferredKey)) return preferredKey;
  if (isShippingCategory.value && statusOptions.value.some((s) => s.key === 'in_progress')) return 'in_progress';
  // Settings -> Shop configuration -> "New tickets start at" (migration 079),
  // e.g. Not Started rather than Reservation, which merely sorts first.
  const shopDefault = settings.defaultTicketStatusKey;
  if (shopDefault && statusOptions.value.some((s) => s.key === shopDefault)) return shopDefault;
  return statusOptions.value[0]?.key || '';
});
// True once someone picks a status by hand, so a later category change
// doesn't undo their choice (it still re-homes an invalid one, below).
const statusTouched = ref(false);
// If the category changes, move the status to that combination's default --
// unless the status was picked by hand and is still valid -- rather than
// leaving it stranded or silently submitting one the backend will reject.
watch(() => form.value.category_key, () => {
  if (!statusTouched.value || !statusOptions.value.some((s) => s.key === form.value.status_key)) {
    form.value.status_key = defaultStatusKey.value;
  }
});

// The sub-category row only appears once the chosen top-level category
// actually has children (settings.childrenOf — N2a).
const subcategoryOptions = computed(
  () => settings.childrenOf('ticket_category', form.value.category_key),
);
const selectedSubcategory = computed(
  () => subcategoryOptions.value.find((c) => c.key === form.value.subcategory_key),
);

function pickSubcategory(key) {
  form.value.subcategory_key = form.value.subcategory_key === key ? '' : key;
  form.value.subcategory_other_text = '';
}

// The instrument is entered right here as Brand + Model (shop feedback,
// Sep 2026) -- no "add a new instrument instead" checkbox, and no
// "— none —" dropdown to get past first. "Brand" is the UI name for an
// instrument family (instruments.FAMILIES); blank means no instrument
// (Housekeeping, Daily To-Do's, etc). A returning customer's instruments
// on file are still offered as a shortcut above it -- picking one (via
// form.instrument_id) replaces these fields rather than creating a
// duplicate instrument record.
const newInstrument = ref({ family: '', model: '', model_id: null, year: '', serial_no: '', nickname: '' });
const usingExistingInstrument = computed(() => Boolean(form.value.instrument_id));

// Creating a customer inline: a walk-in customer shouldn't need a trip to
// the Customers page before we can open their ticket. Address is
// structured (migration 060) because this is what lands on the Xero
// contact the customer gets pushed to.
function blankNewCustomer() {
  return {
    enabled: false, name: '', email: '', phone: '', source: 'direct', address: blankAddress(),
  };
}
const newCustomer = ref(blankNewCustomer());

// N9: multi-instrument jobs. Boss's call was sibling tickets — one full
// ticket per instrument, linked as a family — over a join table, reusing
// the same source_ticket_id "created from another ticket" mechanism
// TicketSubTickets.vue's sub-tickets already use (migration 008), rather
// than a new dedicated schema. Each row here becomes one extra ticket
// created right after the primary, in submit() below; same
// existing-vs-add-new-inline choice the primary instrument field offers.
const siblingInstruments = ref([]);
function blankSibling() {
  return {
    // Same default as the primary instrument: type it in, unless there's
    // something on file to pick.
    mode: instruments.value.length ? 'existing' : 'new', instrument_id: '',
    family: '', model: '', model_id: null, year: '', serial_no: '', nickname: '',
  };
}
function addSibling() {
  siblingInstruments.value.push(blankSibling());
}
function removeSibling(index) {
  siblingInstruments.value.splice(index, 1);
}
// Unchecking "Multi-instrument job" drops whatever sibling rows were
// started — same as any other reveal-on-checkbox section in this form,
// nothing here is meant to persist once the checkbox that shows it is off.
watch(() => form.value.multi_instrument, (on) => {
  if (!on) siblingInstruments.value = [];
});

async function loadCustomerInstruments() {
  form.value.instrument_id = '';
  if (!form.value.customer_id) { instruments.value = []; return; }
  instruments.value = await api.get('/instruments', { customer_id: form.value.customer_id });
}
// CustomerSearchSelect's @change hands back the full row (or null, once
// cleared/typed-over) the moment the pick actually changes.
function onCustomerChange(row) {
  selectedCustomer.value = row;
  loadCustomerInstruments();
}
// "Add a new customer instead" disables the search box, but whoever was
// picked there before would otherwise still be submitted -- and their
// instruments would still be offered as "on file" for someone new.
watch(() => newCustomer.value.enabled, (on) => {
  if (!on) return;
  form.value.customer_id = '';
  selectedCustomer.value = null;
  instruments.value = [];
  form.value.instrument_id = '';
});

// Whichever instrument type is currently selected, however it got picked —
// an existing instrument from the customer's list, or the brand typed in
// above. '' means "nothing selected yet."
const selectedFamily = computed(() => {
  if (!usingExistingInstrument.value) return newInstrument.value.family || '';
  const inst = instruments.value.find((i) => i.id === form.value.instrument_id);
  return inst ? inst.family : '';
});

// N10: mirrors composeTicketTitle in routes/tickets.js exactly —
// "[Client Name] - [\"Nickname\"] [Year] [Family] [Model leaf]", e.g.
// `Dolly Jones - "Old Betsy" 1973 Rhodes Stage 73` — whichever pieces are
// actually present, no dash when either side is empty. Drives both the
// Title field's placeholder/required-ness below and submit()'s own
// fallback check, so a title is never silently sent blank when the
// auto-generated one would also be blank.
//
// `model` is a plain string (InstrumentModelPicker's cascading tree pick,
// flattened to a " / "-joined chain, or manual free text) — modelLeaf
// takes just its last segment, same "the specific model, not the whole
// era/mark path to it" rule the backend's own modelLeaf() applies.
function modelLeaf(model) {
  if (!model) return '';
  const segments = String(model).split('/').map((s) => s.trim()).filter(Boolean);
  return segments.length ? segments[segments.length - 1] : '';
}
// Settings -> Ticket naming's template/mode for whatever's picked -- the
// sub-category's own when it has one (migration 062: Orders & Shipping ->
// Shipping / Shopify / uShip), otherwise the category's. Same rule as
// routes/tickets.js's namingFor.
const naming = computed(() => settings.namingFor(form.value.category_key, form.value.subcategory_key));
const categoryLabel = computed(() => settings.categories.find((c) => c.key === form.value.category_key)?.label || '');

// The picked instrument (on file, or being typed in), for both the title
// preview and the name box's brand + model pre-fill below.
const currentInstrument = computed(() => (usingExistingInstrument.value
  ? instruments.value.find((i) => i.id === form.value.instrument_id)
  : newInstrument.value));

// The template rendered against whatever's picked so far — the exact same
// renderer/template routes/tickets.js's composeTicketTitle uses
// server-side, so what shows here is what the ticket will be titled.
const autoTitlePreview = computed(() => {
  const customerName = newCustomer.value.enabled
    ? newCustomer.value.name.trim()
    : (selectedCustomer.value?.name || '');

  const inst = currentInstrument.value;
  const nickname = inst?.nickname?.trim() || '';
  const year = inst?.year ? String(inst.year).trim() : '';
  const familyLabel = inst?.family ? refData.familyLabel(inst.family) : '';
  const leaf = modelLeaf(inst?.model);

  return renderNamingTemplate(naming.value.template, {
    customerName, nickname, year, familyLabel, modelLeaf: leaf,
    categoryLabel: categoryLabel.value, ticketName: form.value.ticket_name.trim(),
  });
});

// Settings -> Ticket naming's "Standardize" toggle for whichever category
// is currently picked — locks the Title field below to this preview
// instead of letting anyone type over it (backend enforces the same rule
// independently — see routes/tickets.js's namingEnforced).
const namingEnforced = computed(() => naming.value.mode === 'standardize');
const namingPrefill = computed(() => naming.value.mode === 'prefill');
// True once the current category is Standardize *and* its own template
// actually references {ticket_name} -- that's the only situation where
// typing anything still matters (see the Name field below): otherwise
// the whole title is auto-derived from customer/instrument with nothing
// left for a person to contribute.
const usesTicketName = computed(() => (
  namingEnforced.value && templateUsesToken(naming.value.template, 'ticket_name')
));

// Pre-fill mode (migration 062 -- Daily To-Do's, Housekeeping, SideQuests):
// the Title box starts out containing "To-Do: " and the person types the
// rest. Re-filled whenever the category changes, but only while the box
// still holds exactly what was last pre-filled (or nothing) -- anything
// typed is never overwritten. Switching to a non-prefill category clears
// an untouched prefix the same way.
let lastPrefill = '';
watch(() => [naming.value.mode, naming.value.template], () => {
  const untouched = !form.value.title.trim() || form.value.title === lastPrefill;
  const next = namingPrefill.value ? renderPrefill(naming.value.template, { categoryLabel: categoryLabel.value }) : '';
  if (untouched) form.value.title = next;
  lastPrefill = next;
}, { immediate: true });

// Standardize templates flagged naming_name_from_instrument (Shipping:
// "What's being shipped") start the name box as the picked instrument's
// brand + model -- again only while it still holds that auto value, so
// typing "Parts box" instead sticks.
let lastAutoName = '';
function autoNameFor(inst) {
  return inst?.family ? instrumentShortName(refData.familyLabel(inst.family), inst.model) : '';
}
watch(
  () => [usesTicketName.value && naming.value.nameFromInstrument, autoNameFor(currentInstrument.value)],
  ([enabled, name]) => {
    const untouched = !form.value.ticket_name.trim() || form.value.ticket_name === lastAutoName;
    const next = enabled ? name : '';
    if (untouched) form.value.ticket_name = next;
    lastAutoName = next;
  },
  { immediate: true },
);

// Auto-fill on every *change* of instrument type — not on every keystroke
// elsewhere in the form, and not a one-time default, so switching types
// mid-form updates the picker again rather than leaving it stuck on the
// first type's techs.
watch(selectedFamily, (family) => {
  if (!family) return;
  form.value.technician_ids = [...(defaultTechsByFamily.value[family] || [])];
});

// Unsaved-form autosave (drafts.js, kiosk feedback Oct 2026). Manual start:
// the baseline has to be the form *after* onMounted below fills in its
// category/priority/status defaults, or every fresh form would look like a
// draft. NewView also unmounts this form on a tab switch, so a half-built
// ticket now survives that too.
const ticketDraft = useDraft('new-ticket', null, {
  manual: true,
  get: () => ({
    form: form.value,
    newInstrument: newInstrument.value,
    newCustomer: newCustomer.value,
    selectedCustomer: selectedCustomer.value,
    siblingInstruments: siblingInstruments.value,
    vendorOrdersOpen: vendorOrdersOpen.value,
    vendorOrders: vendorOrders.value,
  }),
  set: applyTicketDraft,
});

// Putting a snapshot back has to go through this form's own watchers in
// the right order rather than one big assignment: flipping newCustomer on
// wipes the customer pick, a customer pick needs its instrument list
// fetched (without loadCustomerInstruments() clearing instrument_id), and
// the instrument-type watcher overwrites technician_ids with the defaults.
async function applyTicketDraft(v) {
  newCustomer.value = v.newCustomer;
  await nextTick();
  selectedCustomer.value = v.selectedCustomer;
  instruments.value = v.form.customer_id
    ? await api.get('/instruments', { customer_id: v.form.customer_id }).catch(() => [])
    : [];
  // A draft saved before flags were a settings list has the old booleans.
  form.value = {
    ...v.form,
    flags: v.form.flags || [
      ...(v.form.fast_track ? ['lite'] : []),
      ...(v.form.custom_shop ? ['custom_shop'] : []),
    ],
  };
  delete form.value.fast_track;
  delete form.value.custom_shop;
  newInstrument.value = v.newInstrument;
  vendorOrdersOpen.value = v.vendorOrdersOpen;
  // A draft saved before vendor categories holds a bare vendor id; the
  // picker wants 'v:<id>'. ('__other__' from then still works as-is --
  // isOther()/sourcePayload() accept it.)
  const legacyId = v.vendorOrders?.vendor_id;
  vendorOrders.value = {
    ...v.vendorOrders,
    vendor_id: /^\d+$/.test(String(legacyId ?? '')) ? `v:${legacyId}` : (legacyId ?? ''),
  };
  await nextTick();
  // ...then re-apply what those watchers just reacted to.
  form.value.technician_ids = v.form.technician_ids;
  form.value.title = v.form.title;
  form.value.ticket_name = v.form.ticket_name;
  // The category watcher above may have reset the status to its default;
  // a restored draft keeps whatever the person had left it on.
  form.value.status_key = v.form.status_key;
  statusTouched.value = true;
  siblingInstruments.value = v.siblingInstruments;
}

onMounted(async () => {
  defaultTechsByFamily.value = await api.get('/instruments/default-technicians');
  // Prefer the historical default if it's still active; otherwise fall
  // back to whatever sorts first -- "don't assume a key survives" (N4a).
  const activeCategories = settings.active('ticket_category');
  form.value.category_key = activeCategories.find((c) => c.key === 'repairs_restoration')?.key
    || activeCategories[0]?.key || '';
  const activePriorities = settings.active('priority_tier');
  form.value.priority_key = activePriorities.find((p) => p.key === 'standard_priority')?.key
    || activePriorities[0]?.key || '';
  // Needs the category above: the starting status depends on it (shop-wide
  // default, category override, shipping).
  form.value.status_key = defaultStatusKey.value;
  await prefillFromQuery();
  await nextTick();
  ticketDraft.start();
});

// "New ticket" on an instrument's page (InstrumentDetailView) lands here
// with ?customer_id=&instrument_id= -- start with both picked, the same as
// choosing them by hand.
async function prefillFromQuery() {
  const customerId = Number(route.query.customer_id) || null;
  const instrumentId = Number(route.query.instrument_id) || null;
  if (!customerId) return;
  try {
    selectedCustomer.value = await api.get(`/customers/${customerId}`);
    form.value.customer_id = customerId;
    instruments.value = await api.get('/instruments', { customer_id: customerId });
    if (instrumentId && instruments.value.some((i) => i.id === instrumentId)) {
      form.value.instrument_id = instrumentId;
    }
  } catch {
    // A stale link just leaves the form blank.
  }
}

async function submit() {
  error.value = '';
  // Category is a button row now, not a <select required> (N2c) — no
  // native HTML validation to lean on, so it's checked explicitly here.
  if (!form.value.category_key) { error.value = 'Pick a category.'; return; }
  if (selectedSubcategory.value?.meta?.allow_free_text && !form.value.subcategory_other_text.trim()) {
    error.value = `Say what "${selectedSubcategory.value.label}" is.`;
    return;
  }
  // N1: title itself is only required when there's nothing to auto-generate
  // one from (see autoTitlePreview and composeTicketTitle in
  // routes/tickets.js — this mirrors that exact rule). A naming-enforced
  // category never requires one typed in — it always gets the generated
  // name, even if that generated name happens to be empty (an admin's
  // template problem to notice and fix, not something to block this form
  // over — the backend will surface it as its own "title is required"
  // error if it truly comes up empty).
  if (!namingEnforced.value && !form.value.title.trim() && !autoTitlePreview.value) {
    error.value = 'Give this ticket a title, or pick a customer/instrument to generate one.';
    return;
  }
  // Pre-fill: "To-Do: " on its own isn't a name (backend checks the same).
  if (namingPrefill.value) {
    const prefix = prefillPrefix(naming.value.template, { categoryLabel: categoryLabel.value });
    if (prefix && form.value.title.trim().replace(/[\s:|,–—-]+$/, '') === prefix) {
      error.value = `Add a name after "${prefix}:".`;
      return;
    }
  }
  if (usesTicketName.value && !form.value.ticket_name.trim()) {
    error.value = `${naming.value.nameLabel} is required.`;
    return;
  }
  busy.value = true;
  try {
    const payload = { ...form.value };
    if (payload.subcategory_other_text) payload.subcategory_other_text = payload.subcategory_other_text.trim();
    // A blank title is a real, valid submission now (N1) — POST /tickets
    // composes one from the customer/instrument. Trim rather than send a
    // whitespace-only title through as if it were meaningful. A
    // naming-enforced category ignores this field server-side regardless
    // (routes/tickets.js), but sending null rather than whatever's stale
    // in the (disabled) input keeps the request honest about what this
    // form actually let someone type.
    payload.title = namingEnforced.value ? null : (payload.title.trim() || null);
    // Sent regardless of usesTicketName -- harmless for a category whose
    // template doesn't reference {ticket_name} (backend just stores it
    // unused, same as any other field a category's rules don't happen to
    // care about), and keeps this in sync with whatever's actually in
    // the (possibly hidden) Name field above.
    payload.ticket_name = form.value.ticket_name.trim() || null;

    if (newCustomer.value.enabled && newCustomer.value.name.trim()) {
      const created = await api.post('/customers', {
        name: newCustomer.value.name.trim(),
        email: newCustomer.value.email.trim() || null,
        phone: newCustomer.value.phone.trim() || null,
        source: newCustomer.value.source || null,
        ...newCustomer.value.address,
      });
      payload.customer_id = created.id;
    }

    if (!usingExistingInstrument.value && newInstrument.value.family) {
      const created = await api.post('/instruments', {
        family: newInstrument.value.family,
        model: newInstrument.value.model || null,
        model_id: newInstrument.value.model_id ?? null, // catalog link (migration 086)
        year: newInstrument.value.year || null,
        serial_no: newInstrument.value.serial_no || null,
        nickname: newInstrument.value.nickname.trim() || null,
        customer_id: payload.customer_id || null,
      });
      payload.instrument_id = created.id;
    }

    // Blank <select> values are '' — the API wants null. (technician_ids is
    // already a real array, so it doesn't need this treatment.)
    for (const k of ['customer_id', 'instrument_id', 'drop_off_date', 'due_date',
      'subcategory_key', 'subcategory_other_text']) {
      if (payload[k] === '') payload[k] = null;
    }

    const ticket = await api.post('/tickets', payload);
    createdTicketId.value = ticket.id;
    // The ticket exists now -- a restorable copy of this form could only
    // ever be submitted again as a duplicate.
    ticketDraft.stop();

    // Vendor Orders (bottom-of-form disclosure): only fires once the
    // section was actually opened *and* a vendor picked -- opening it and
    // leaving it blank creates nothing, same "only submit if there's
    // actually something there" gating the primary instrument's own
    // inline-add form uses above. Runs after the ticket exists (needs its
    // real id for parts_order_tickets, and its real title -- not the
    // client-side autoTitlePreview -- for a naming-enforced category
    // whose composed title this form can only ever approximate).
    let vendorOrdersError = '';
    if (vendorOrdersOpen.value && (vendorOrders.value.vendor_id || vendorOrders.value.vendor_other.trim())) {
      try {
        await api.post('/parts', {
          ...sourcePayload(vendorOrders.value.vendor_id, vendorOrders.value.vendor_other),
          item: ticket.title,
          quantity: vendorOrders.value.quantity || null,
          notes: vendorOrders.value.notes || null,
          ticket_ids: [ticket.id],
        });
      } catch (err) {
        vendorOrdersError = err.message;
      }
    }

    // N9: one sibling ticket per additional instrument, each linked back
    // via source_ticket_id — same category/priority/technicians/notes as
    // the primary (not re-resolved per family), title left blank so N1's
    // composeTicketTitle generates a per-instrument one on the backend.
    // Blank rows (nothing picked/typed) are silently skipped, same
    // "only submit if there's actually something there" gating the
    // primary instrument's own inline-add form uses above.
    const siblingFailures = [];
    if (form.value.multi_instrument) {
      for (const sib of siblingInstruments.value) {
        try {
          let instrumentId = null;
          if (sib.mode === 'existing') {
            if (!sib.instrument_id) continue;
            instrumentId = sib.instrument_id;
          } else {
            if (!sib.family) continue;
            // eslint-disable-next-line no-await-in-loop -- siblings are
            // created one at a time, deliberately: each is an independent
            // POST /tickets call (there's no multi-row transactional
            // endpoint), so sequential keeps a failure attributable to
            // exactly one sibling rather than firing them all at once and
            // untangling which one broke.
            const createdInst = await api.post('/instruments', {
              family: sib.family,
              model: sib.model || null,
              model_id: sib.model_id ?? null,
              year: sib.year || null,
              serial_no: sib.serial_no || null,
              nickname: sib.nickname.trim() || null,
              customer_id: payload.customer_id || null,
            });
            instrumentId = createdInst.id;
          }
          // A Pre-fill title ("To-Do: Clean the paint station") is typed,
          // not generated, so each sibling carries it; a generated title
          // is left for the backend to compose per instrument. Likewise a
          // name box that was only ever the auto brand + model (Shipping)
          // is re-derived from each sibling's own instrument.
          const sibInst = sib.mode === 'existing'
            ? instruments.value.find((x) => x.id === sib.instrument_id) : sib;
          const sibTicketName = lastAutoName && payload.ticket_name === lastAutoName
            ? (autoNameFor(sibInst) || payload.ticket_name) : payload.ticket_name;
          // eslint-disable-next-line no-await-in-loop -- see above
          await api.post('/tickets', {
            title: namingPrefill.value ? payload.title : null,
            ticket_name: sibTicketName,
            category_key: payload.category_key,
            subcategory_key: payload.subcategory_key,
            subcategory_other_text: payload.subcategory_other_text,
            priority_key: payload.priority_key,
            flags: payload.flags,
            status_key: payload.status_key,
            customer_id: payload.customer_id,
            instrument_id: instrumentId,
            technician_ids: payload.technician_ids,
            notes: payload.notes,
            drop_off_date: payload.drop_off_date,
            due_date: payload.due_date,
            multi_instrument: true,
            qc_required: payload.qc_required,
            shipping_contact_info: payload.shipping_contact_info,
            shipping_direction: payload.shipping_direction,
            source_ticket_id: ticket.id,
          });
        } catch (err) {
          siblingFailures.push(err.message);
        }
      }
    }

    if (siblingFailures.length || vendorOrdersError) {
      // The primary (and any siblings that DID succeed) are real,
      // already-created tickets — staying put with a link beats
      // navigating away and losing track of a partial failure, or
      // silently swallowing it.
      const parts = [];
      if (siblingFailures.length) {
        parts.push(`${siblingFailures.length} additional instrument(s) failed: ${siblingFailures.join('; ')}`);
      }
      if (vendorOrdersError) parts.push(`its Vendor Orders order failed: ${vendorOrdersError}`);
      error.value = `Ticket #${ticket.id} was created, but ${parts.join('; and ')}. `
        + `You can add what's missing from the ticket page.`;
      return;
    }

    router.push({ name: 'ticket', params: { id: ticket.id } });
  } catch (err) {
    error.value = err.message;
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div>
    <form class="card ticket-form" @submit.prevent="submit">
      <DraftNotice :draft="ticketDraft" />

      <!-- Two columns once the form is wide enough (desktop). Left: customer
           at the top, then the job, then dates. Right: who it's assigned
           to, then the instrument (shop feedback, Dec 2026 -- customer
           first, assignment beside it). Notes, shipping, extra instruments
           and vendor orders run full width below. Narrow (mobile) the two
           column wrappers drop out (display: contents) and `order` stacks
           the sections as customer, job, instrument, assign, dates -- see
           the style block. -->
      <div class="ticket-layout">
        <div class="tl-col tl-left">
          <div class="tl-customer">
            <div class="field">
              <label>Customer</label>
              <CustomerSearchSelect
                v-model="form.customer_id" :disabled="newCustomer.enabled"
                placeholder="Search customers (leave blank for internal / inventory)…"
                @change="onCustomerChange"
              />
            </div>

            <div class="field">
              <label class="checkbox">
                <input v-model="newCustomer.enabled" type="checkbox" />
                <span>Add a new customer instead</span>
              </label>
            </div>

            <div v-if="newCustomer.enabled" class="card tight" style="margin-bottom: 14px">
              <div class="field-row">
                <div class="field">
                  <label>Name *</label>
                  <input v-model="newCustomer.name" required placeholder="Steve Dawson" />
                </div>
                <div class="field">
                  <label>Source</label>
                  <select v-model="newCustomer.source">
                    <option v-for="src in CUSTOMER_SOURCES" :key="src.value" :value="src.value">{{ src.label }}</option>
                  </select>
                </div>
              </div>
              <div class="field-row">
                <div class="field">
                  <label>Email</label>
                  <input v-model="newCustomer.email" type="email" autocomplete="email" />
                </div>
                <div class="field">
                  <label>Phone</label>
                  <input v-model="newCustomer.phone" type="tel" autocomplete="tel" />
                </div>
              </div>
              <AddressFields v-model="newCustomer.address" />
              <p class="muted small" style="margin: 0">
                Sent to Xero as this contact's billing address when the customer is created.
              </p>
            </div>
          </div>

          <div class="tl-job">
            <div class="field">
              <label>Category *</label>
              <div class="row">
                <button
                  v-for="c in settings.topLevel('ticket_category')" :key="c.key"
                  type="button" class="small" :class="{ primary: form.category_key === c.key }"
                  @click="pickCategory(c.key)"
                >{{ c.label }}</button>
              </div>
            </div>

            <!-- N2c: only appears once the chosen category actually has children
                 (N2a) — Repairs & Restoration's Custom Shop/Inventory
                 Restorations, SideQuests' Hunt/R&D/Outreach/Other. Optional: the
                 parent category is a perfectly good bucket on its own. -->
            <div v-if="subcategoryOptions.length" class="field">
              <label>Sub-category</label>
              <div class="row">
                <button
                  v-for="c in subcategoryOptions" :key="c.key"
                  type="button" class="small" :class="{ primary: form.subcategory_key === c.key }"
                  @click="pickSubcategory(c.key)"
                >{{ c.label }}</button>
              </div>
            </div>
            <div v-if="selectedSubcategory?.meta?.allow_free_text" class="field">
              <label>{{ selectedSubcategory.label }} — what is it? *</label>
              <input v-model="form.subcategory_other_text" placeholder="e.g. estate sale walkthrough" />
            </div>

            <div class="field">
              <label>Title{{ namingEnforced || autoTitlePreview ? '' : ' *' }}</label>
              <input
                v-if="namingEnforced"
                :value="autoTitlePreview" disabled
                :title="usesTicketName
                  ? `This category uses a standardized name (Settings → Ticket naming) — fill in ${naming.nameLabel} below.`
                  : 'This category uses a standardized name (Settings → Ticket naming) — nothing to type here.'"
              />
              <input
                v-else
                v-model="form.title"
                :required="!autoTitlePreview"
                :placeholder="autoTitlePreview || 'e.g. Steve Dawson — Wurlitzer 200A full resto'"
              />
              <!-- N1: only shown once there's actually something to preview — a
                   blank title plus no customer/instrument is still a hard error
                   (submit() above), same as before this packet. Not shown at all
                   once naming_enforced -- the disabled field above already shows
                   exactly what the ticket will be titled, live. -->
              <p v-if="!namingEnforced && !namingPrefill && autoTitlePreview && !form.title.trim()" class="muted small" style="margin: 4px 0 0">
                Left blank, this ticket will be titled "{{ autoTitlePreview }}".
              </p>
            </div>

            <!-- Naming panel (migration 057): the free-text slot this category's
                 standardized template folds in via {ticket_name} -- e.g.
                 "Housekeeping: Mop the floors". Only appears once usesTicketName
                 says the template actually does something with it; every other
                 Standardize category has nothing here to type. -->
            <div v-if="usesTicketName" class="field">
              <label>{{ naming.nameLabel }} *</label>
              <input v-model="form.ticket_name" :placeholder="naming.nameFromInstrument ? 'Picked up from the instrument below, or type it' : ''" />
              <p class="muted small" style="margin: 4px 0 0">
                Filled into the standardized title above as you type.
              </p>
            </div>

            <div class="field-row">
              <div class="field">
                <label>Priority *</label>
                <!-- Wraps the checkboxes under the select when the column is
                     narrow (two-column layout on a laptop) instead of
                     squeezing the select to nothing. -->
                <div class="row" style="flex-wrap: wrap; row-gap: 6px">
                  <select v-model="form.priority_key" required style="flex: 1 1 7.5em; min-width: 7.5em">
                    <option v-for="p in settings.active('priority_tier')" :key="p.key" :value="p.key">
                      {{ p.label }}
                    </option>
                  </select>
                  <label
                    v-for="f in settings.activeFlags" :key="f.key"
                    class="checkbox nowrap" style="margin: 0"
                  >
                    <input v-model="form.flags" type="checkbox" :value="f.key" />
                    <span>{{ f.label }}</span>
                  </label>
                </div>
              </div>
              <div class="field">
                <label>Status</label>
                <select v-model="form.status_key" @change="statusTouched = true">
                  <option v-for="s in statusOptions" :key="s.key" :value="s.key">
                    {{ s.label }}
                  </option>
                </select>
              </div>
            </div>
          </div>

          <div class="tl-dates">
            <div class="field-row">
              <div class="field">
                <label>Date of Order/Queue</label>
                <input v-model="form.drop_off_date" type="date" />
              </div>
              <div class="field">
                <label>Target date</label>
                <input v-model="form.due_date" type="date" />
              </div>
            </div>
          </div>
        </div>

        <div class="tl-col tl-right">
          <div class="tl-assign">
            <!-- N8: tech level moved to the per-task picker (TicketTasks.vue,
                 after the ticket exists) — a ticket's tasks can span more than
                 one level, which a single ticket-wide field never could. The
                 tech_level_key column stays on tickets (it costs nothing to
                 leave it), it just isn't set here anymore. -->

            <div class="field">
              <label>Assign to</label>
              <TechnicianPicker v-model="form.technician_ids" />
            </div>
          </div>

          <div class="tl-instrument">
            <!-- Instrument: Brand + Model right on the form (shop feedback) —
                 a returning customer's instruments on file are a shortcut
                 above it, not a gate in front of it. -->
            <div v-if="instruments.length" class="field">
              <label>Instrument on file</label>
              <select v-model="form.instrument_id">
                <option value="">— new instrument (enter below) —</option>
                <option v-for="i in instruments" :key="i.id" :value="i.id">
                  {{ refData.familyLabel(i.family) }} · <template v-if="i.nickname">"{{ i.nickname }}" </template>{{ i.model }}
                </option>
              </select>
            </div>

            <div v-if="!usingExistingInstrument" class="field-row">
              <div class="field">
                <label>Brand</label>
                <select v-model="newInstrument.family">
                  <option value="">— no instrument —</option>
                  <option v-for="f in refData.families" :key="f" :value="f">{{ refData.familyLabel(f) }}</option>
                </select>
              </div>
              <div class="field">
                <label>Model</label>
                <InstrumentModelPicker :family="newInstrument.family" v-model="newInstrument.model" v-model:model-id="newInstrument.model_id" />
              </div>
            </div>
            <div v-if="!usingExistingInstrument && newInstrument.family" class="field-row">
              <div class="field">
                <label>Year</label>
                <input v-model="newInstrument.year" placeholder="1972" />
              </div>
              <div class="field">
                <label>Serial</label>
                <input v-model="newInstrument.serial_no" />
              </div>
              <div class="field">
                <label>Nickname</label>
                <input v-model="newInstrument.nickname" placeholder="e.g. Old Betsy" />
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="field">
        <label>Notes &amp; parts</label>
        <textarea v-model="form.notes" placeholder="Grommets, hammer tips, tune & voice…" />
        <p class="muted small" style="margin: 4px 0 0">
          Posted as the ticket's first note<template v-if="form.customer_id || newCustomer.enabled">
            (and to the customer's Xero history)</template>. More notes can be added from the ticket.
        </p>
      </div>

      <div class="field row">
        <label class="checkbox" style="margin: 0">
          <input v-model="form.multi_instrument" type="checkbox" />
          <span>Multi-instrument job</span>
        </label>
      </div>

      <!-- Every Orders & Shipping ticket is a shipping/logistics job now —
           no checkbox to ask, just the destination for
           it. Covers the case "Ship this instrument" can't: an *inbound*
           shipment, where there's no existing ticket yet to launch that
           from. -->
      <div v-if="isShippingCategory" class="field">
        <label>Direction</label>
        <div class="row" style="margin-bottom: 10px">
          <button
            type="button" class="small" :class="{ primary: form.shipping_direction !== 'inbound' }"
            @click="form.shipping_direction = 'outbound'"
          >Outbound</button>
          <button
            type="button" class="small" :class="{ primary: form.shipping_direction === 'inbound' }"
            @click="form.shipping_direction = 'inbound'"
          >Inbound</button>
          <span class="muted small">
            {{ form.shipping_direction === 'inbound' ? 'Coming to the shop' : 'Leaving the shop' }}
          </span>
        </div>
        <label>{{ form.shipping_direction === 'inbound' ? 'Shipping from' : 'Shipping to' }} / contact info</label>
        <input
          v-model="form.shipping_contact_info"
          :placeholder="form.shipping_direction === 'inbound'
            ? 'Name, address, phone — whoever is sending it in'
            : 'Name, address, phone — whatever this destination needs'"
        />
        <p v-if="form.multi_instrument" class="muted small" style="margin: 4px 0 0">
          Direction and contact info are copied onto every additional instrument's ticket below too, since they're going to / coming from the same place.
        </p>
      </div>

      <!-- N9: sibling tickets, one per additional instrument, created
           right after the primary (submit() above) and linked back via
           source_ticket_id — same family mechanism as sub-tickets. -->
      <div v-if="form.multi_instrument" class="card tight" style="margin-bottom: 14px">
        <div class="row" style="margin-bottom: 10px">
          <strong class="small">Additional instruments</strong>
          <span class="muted small">— one more ticket per instrument, same customer/category/techs</span>
          <div class="spacer" />
          <button type="button" class="small" @click="addSibling">+ Add instrument</button>
        </div>
        <div v-if="!siblingInstruments.length" class="empty">
          None added yet — this job will just be the one ticket above.
        </div>
        <div
          v-for="(sib, i) in siblingInstruments" :key="i"
          class="field-row" style="align-items: end; margin-bottom: 10px"
        >
          <div class="field" style="flex: none; margin: 0">
            <label>&nbsp;</label>
            <select v-model="sib.mode" style="width: auto">
              <option v-if="instruments.length" value="existing">On file</option>
              <option value="new">New</option>
            </select>
          </div>
          <template v-if="sib.mode === 'existing'">
            <div class="field" style="margin: 0">
              <label>Instrument</label>
              <select v-model="sib.instrument_id">
                <option value="">— pick one —</option>
                <option
                  v-for="inst in instruments.filter((x) => x.id !== form.instrument_id)"
                  :key="inst.id" :value="inst.id"
                >
                  {{ refData.familyLabel(inst.family) }} · <template v-if="inst.nickname">"{{ inst.nickname }}" </template>{{ inst.model }}
                </option>
              </select>
            </div>
          </template>
          <template v-else>
            <div class="field" style="margin: 0">
              <label>Brand</label>
              <select v-model="sib.family">
                <option value="">— pick a brand —</option>
                <option v-for="f in refData.families" :key="f" :value="f">{{ refData.familyLabel(f) }}</option>
              </select>
            </div>
            <div class="field" style="margin: 0">
              <label>Model</label>
              <InstrumentModelPicker :family="sib.family" v-model="sib.model" v-model:model-id="sib.model_id" />
            </div>
            <div class="field" style="margin: 0">
              <label>Nickname</label>
              <input v-model="sib.nickname" placeholder="e.g. Old Betsy" />
            </div>
          </template>
          <div class="field" style="flex: none; margin: 0">
            <label>&nbsp;</label>
            <button type="button" class="small" @click="removeSibling(i)">Remove</button>
          </div>
        </div>
      </div>

      <!-- Vendor Orders: collapsed by default, at the bottom of the form --
           creates one supplies order named after this ticket once it
           exists (see submit()). Nothing here is required; opening it and
           picking nothing creates no order at all. -->
      <div class="field">
        <button
          type="button" class="disclosure-toggle boxed"
          :class="{ open: vendorOrdersOpen }" :aria-expanded="vendorOrdersOpen ? 'true' : 'false'"
          @click="vendorOrdersOpen = !vendorOrdersOpen"
        >
          <span class="disclosure-caret">▸</span>
          <span>Vendor Orders</span>
          <span class="disclosure-hint">Optional — order supplies for this job</span>
        </button>
        <div v-if="vendorOrdersOpen" class="card tight" style="margin-top: 10px">
          <p class="muted small" style="margin-top: 0">
            Order supplies for this job, named after the ticket itself. Shows up here and on the
            ticket's own Vendor Orders box once it's created, and in Parts / Supplies either way.
          </p>
          <div class="field-row" style="align-items: end">
            <div class="field" style="margin-bottom: 0">
              <label>Vendor</label>
              <VendorSelect v-model="vendorOrders.vendor_id" />
            </div>
            <div v-if="isOther(vendorOrders.vendor_id)" class="field" style="margin-bottom: 0">
              <label>Vendor name</label>
              <input v-model="vendorOrders.vendor_other" placeholder="New supplier's name" />
            </div>
            <div class="field" style="margin-bottom: 0">
              <label>Quantity</label>
              <input v-model="vendorOrders.quantity" />
            </div>
          </div>
          <div class="field" style="margin: 12px 0 0">
            <label>Notes</label>
            <textarea v-model="vendorOrders.notes" rows="3" style="min-height: 64px" />
          </div>
        </div>
      </div>

      <div v-if="error" class="alert" style="margin-bottom: 14px">
        {{ error }}
        <RouterLink v-if="createdTicketId" :to="{ name: 'ticket', params: { id: createdTicketId } }">
          Go to ticket #{{ createdTicketId }} →
        </RouterLink>
      </div>

      <div class="row">
        <button class="primary" type="submit" :disabled="busy">
          {{ busy ? 'Creating…' : 'Create ticket' }}
        </button>
        <button type="button" @click="router.back()">Cancel</button>
      </div>
    </form>
  </div>
</template>

<style scoped>
/* See the .ticket-layout comment in the template. A container query (not a
   media query) so the switch follows the form's own width. */
.ticket-form { container: ticket-form / inline-size; }

/* Narrow: one column. The column wrappers step aside so each section can be
   placed on its own -- customer, job, instrument, assign, dates. */
.ticket-layout { display: flex; flex-direction: column; }
.tl-col { display: contents; }
.tl-customer { order: 1; }
.tl-job { order: 2; }
.tl-instrument { order: 3; }
.tl-assign { order: 4; }
.tl-dates { order: 5; }

@container ticket-form (min-width: 860px) {
  .ticket-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    column-gap: 28px;
  }
  /* Real columns here (not grid areas), so a tall section on one side --
     the new-customer card, say -- never opens a gap on the other. */
  .tl-col { display: block; }
  .tl-right {
    padding-left: 28px;
    border-left: 1px solid var(--border);
  }
  /* Full-width section below the columns starts on a clean line. */
  .ticket-layout + * { margin-top: 4px; }
}
</style>
