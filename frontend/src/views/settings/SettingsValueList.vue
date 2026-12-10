<script setup>
/**
 * One settings value list -- ticket categories, statuses, priority tiers or
 * tech levels (router.js passes `category`). Moved out of the old one-page
 * SettingsView.vue unchanged; the extra columns per list are still picked
 * by `category` below.
 *
 * The `key` of a settings row is deliberately not editable — tickets
 * reference it, and its immutability is what lets a rename propagate safely
 * to historical tickets. Renaming edits the label only. Deleting is refused
 * while any ticket still carries the key; retiring hides it from new
 * tickets instead.
 */
import { ref, computed, onMounted } from 'vue';
import api from '../../api';
import { STATUS_COLORS } from '../../statusColors';
import { useSettings, useRefData } from '../../stores';

const props = defineProps({
  category: { type: String, required: true },
  title: { type: String, required: true },
  description: { type: String, default: '' },
});

const settings = useSettings();
const refData = useRefData();
const error = ref('');
const notice = ref('');

async function refresh() {
  await settings.load(true);
  await refData.load(true);
}

const newLabel = ref({});
// N2a: only ticket_category rows can have a parent today (the SideQuests
// tree and "Custom Shop as a sub-category" are the two things asking for
// it) — keyed by category the same way newLabel is, in case another
// category ever wants this too.
const newParentKey = ref({ [props.category]: '' });

// The template below was written for a loop over every list; the single
// list this page shows stands in for that loop's variable.
const category = computed(() => props.category);

// N2a: values with no parent (retired ones excluded — you can't nest under
// something hidden from new tickets) offered as parent choices when adding
// or reparenting a row. Settings supports only one level of nesting
// (backend/src/services/settings.js's validateParentKey), so a value that
// already has a parent is never itself offered as one.
function topLevelOptions(category, excludeKey) {
  return (settings.data[category] || [])
    .filter((r) => !r.retired && !r.meta?.parent_key && r.key !== excludeKey);
}

// A row that already has sub-values of its own can't also become a child —
// that would chain to three levels of nesting, which validateParentKey on
// the backend refuses (see settings.js). Used to swap the parent picker for
// plain text on rows this applies to, rather than showing choices that
// would just be rejected.
function hasChildren(category, key) {
  return (settings.data[category] || []).some((r) => r.meta?.parent_key === key);
}

async function addValue(category) {
  error.value = '';
  notice.value = '';
  const label = (newLabel.value[category] || '').trim();
  if (!label) return;
  try {
    const rows = settings.data[category] || [];
    const parentKey = newParentKey.value[category] || null;
    await api.post('/settings', {
      category,
      label,
      sort_order: (rows[rows.length - 1]?.sort_order || 0) + 10,
      ...(parentKey ? { meta: { parent_key: parentKey } } : {}),
    });
    newLabel.value[category] = '';
    newParentKey.value[category] = '';
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function setParent(row, parentKey) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { meta: { ...row.meta, parent_key: parentKey || null } });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function rename(row, label) {
  if (label === row.label) return;
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { label });
    notice.value = `Renamed to "${label}". Existing tickets follow the new name automatically.`;
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function toggleRetired(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { retired: !row.retired });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function reorder(row, delta) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { sort_order: row.sort_order + delta });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function remove(row) {
  error.value = '';
  notice.value = '';
  if (!confirm(`Delete "${row.label}" permanently?`)) return;
  try {
    await api.del(`/settings/${row.id}`);
    await refresh();
  } catch (err) {
    // The API refuses when the value is in use and says by how many tickets.
    error.value = err.message;
  }
}

// Per-category auto-assignment (e.g. every Shipping ticket goes straight to
// the shipping manager). Stored on the ticket_category row's own meta so no
// new table is needed; resolveNewTicketFields (backend) reads it whenever a
// ticket is created without an explicit assignee — manual, Shopify-order,
// and inventory-purchase tickets alike.
async function setDefaultAssignee(row, employeeId) {
  error.value = '';
  notice.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, default_assignee_id: employeeId ? Number(employeeId) : null },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-category "Ship this instrument" quick-action visibility (see
// stores.js's shipButtonAllowed) — same meta-on-the-category-row storage as
// setDefaultAssignee above, just a plain boolean instead of an id.
async function toggleShipButton(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, hide_ship_button: !row.meta.hide_ship_button },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-category visibility in the Queue page's "By category" picker (see
// stores.js's categoriesForQueuePicker) — same meta-on-the-category-row
// storage as toggleShipButton above. Meant for narrowing that picker down
// to "catch-all" categories that don't usually carry an instrument
// (Shipping, Daily To-Do's, ...); instrument-tied categories (Servicing,
// Inventory Restorations) are better browsed by instrument family instead.
async function toggleQueuePicker(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, hide_from_category_queue: !row.meta.hide_from_category_queue },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Auto-create-a-task-from-the-ticket's-title (routes/tickets.js's
// insertTicketRow) — generalized off a hardcoded Housekeeping-only check,
// migration 051. Housekeeping and Daily To-Do's both start with this on.
async function toggleAutoTaskFromTitle(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, auto_task_from_title: !row.meta.auto_task_from_title },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-category QC panel visibility on the ticket detail page (see
// stores.js's qcAllowed) — same pattern and same starting value (on by
// default) as toggleShipButton. For a category that never involves an
// instrument going through quality control (Daily To-Do's, Housekeeping,
// SideQuests, ...), this hides the panel entirely instead of showing an
// always-empty "Start round 1" button.
async function toggleQc(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, hide_qc: !row.meta.hide_qc },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-category "Status notes" (Service done / Service needed) visibility on
// the ticket detail page — see stores.js's statusNotesAllowed. Same pattern
// as toggleShipButton, just the opposite starting value (off by default).
async function toggleStatusNotes(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, show_status_notes: !row.meta.show_status_notes },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-category "Customer progress update" card visibility on the ticket
// detail page (see stores.js's progressUpdateAllowed) — same pattern and
// same starting value (on by default) as toggleShipButton. Shipping
// tickets are hidden separately via is_shipping, not through this.
async function toggleProgressUpdate(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, hide_progress_update: !row.meta.hide_progress_update },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-priority "Highlight in tasks" toggle on the dashboard's My tasks
// card (see stores.js's highlightTasksForPriority) — same pattern as
// toggleStatusNotes, off by default.
async function toggleHighlightTasks(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, highlight_in_tasks: !row.meta.highlight_in_tasks },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-priority "Queue flag" toggle (migration 080): a tag beside the title
// on the Queue page, like Lite's -- see stores.js's priorityFlagged.
async function toggleQueueFlag(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, queue_flag: !row.meta.queue_flag },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Color picker (ticket_status, vendor_status and ticket_flag rows): stores the
// color's name in meta.color, which every pill / row highlight reads
// (stores.js's colorFor, statusColors.js for the palette).
async function setStatusColor(row, color) {
  if ((row.meta?.color || 'slate') === color) return;
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { meta: { ...row.meta, color } });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-status "Unlocks tasks" flag (migration 022) — whether
// a ticket sitting in this status has its tasks surfaced on anyone's
// dashboard (stores.js's unlocksTasks). Same on/off-meta-flag pattern as
// every toggle above, just scoped to ticket_status rows instead of
// ticket_category ones.
async function toggleUnlocksTasks(row) {
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, {
      meta: { ...row.meta, unlocks_tasks: !row.meta.unlocks_tasks },
    });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Per-status "Queue section" (migration 065): statuses given the same
// name share one box on the Queue page and dashboard, ordered as one list
// (Reservation + Not Started share "waiting" out of the box). Blank = the
// status is its own box, as before. The backend normalizes the name
// (trim + lowercase) and, when a status joins a section, re-seeds that
// section's order oldest Date of Order/Queue first — see
// services/settings.js update().
async function saveQueueGroup(row, value) {
  const next = String(value || '').trim().toLowerCase();
  if (next === String(row.meta.queue_group || '')) return;
  error.value = '';
  try {
    await api.patch(`/settings/${row.id}`, { meta: { ...row.meta, queue_group: next || null } });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

// Which ticket categories a status is EXCLUDED from (empty/absent meta
// means "every category" — see services/settings.js). A
// denylist, not an allowlist (N4a) — unchecking a box means "this category
// is excluded," so a category added later in Settings is unaffected by
// this status's existing exclusions and stays available by default,
// instead of needing every status edited by hand to pick it up.
function excludedCategoriesForStatusRow(row) {
  const excluded = row.meta?.excluded_categories;
  return Array.isArray(excluded) && excluded.length ? excluded : [];
}

// Whether a status is offered on shipping tickets (tickets.is_shipping --
// "Ship this instrument" sub-tickets and anything created as a shipping
// job, migration 028). meta.excluded_for_shipping (migration 029) is checked
// independently of the category boxes, in both stores.js's
// statusesForCategory and services/settings.js's statusAppliesToCategory,
// so a status can be enabled for Orders & Shipping / uShip and still be
// hidden on a shipping ticket. This box is the only way to see or change
// that flag. Checked means "applies to shipping tickets," i.e. NOT
// excluded -- same direction as the category boxes beside it.
async function toggleStatusShipping(row, checked) {
  error.value = '';
  const meta = { ...row.meta };
  if (checked) delete meta.excluded_for_shipping;
  else meta.excluded_for_shipping = true;
  try {
    await api.patch(`/settings/${row.id}`, { meta });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

async function toggleStatusCategory(row, categoryKey, checked) {
  error.value = '';
  const current = excludedCategoriesForStatusRow(row);
  // Checked means "applies to this category," i.e. NOT excluded.
  const next = checked
    ? current.filter((k) => k !== categoryKey)
    : Array.from(new Set([...current, categoryKey]));
  try {
    await api.patch(`/settings/${row.id}`, { meta: { ...row.meta, excluded_categories: next } });
    await refresh();
  } catch (err) {
    error.value = err.message;
  }
}

onMounted(refresh);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">{{ title }}</h1>
        <p class="muted small" style="margin: 0">
          {{ description || "Renaming a value updates it everywhere. Deleting is blocked while tickets still use it — retire it instead to hide it from new tickets." }}
        </p>
      </div>
    </div>

    <div v-if="error" class="alert" style="margin-bottom: 16px">{{ error }}</div>
    <div v-if="notice" class="alert ok" style="margin-bottom: 16px">{{ notice }}</div>

    <div class="card">
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Label</th>
            <th v-if="category === 'ticket_category'">Parent</th>
            <th v-if="category === 'ticket_category'">Default assignee</th>
            <th v-if="category === 'ticket_category'">Ship button</th>
            <th v-if="category === 'ticket_category'">Progress update</th>
            <th v-if="category === 'ticket_category'">Service log &amp; notes</th>
            <th v-if="category === 'ticket_category'">Queue picker</th>
            <th v-if="category === 'ticket_category'">Auto-task from title</th>
            <th v-if="category === 'ticket_category'">QC</th>
            <th v-if="category === 'ticket_status'">Applies to</th>
            <th v-if="category === 'ticket_status'">Unlocks tasks</th>
            <th
              v-if="category === 'ticket_status'"
              title="Statuses with the same name share one box on the Queue, ordered together"
            >Queue section</th>
            <th v-if="category === 'priority_tier'">Highlight in tasks</th>
            <th v-if="category === 'priority_tier'" title="Show this priority as a tag beside the ticket title on the Queue">Queue flag</th>
            <th v-if="category === 'ticket_status' || category === 'vendor_status' || category === 'ticket_flag'">Color</th>
            <th>Order</th><th class="actions-col" />
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in settings.data[category] || []" :key="row.id">
            <td>
              <input
                :value="row.label" style="min-width: 180px"
                @change="rename(row, $event.target.value)"
              />
              <!-- The key used to be its own column; under the label it
                   leaves room for the action buttons beside the sidebar. -->
              <div>
                <code class="muted small">{{ row.key }}</code>
                <span v-if="row.retired" class="pill slate" style="margin-left: 6px">Retired</span>
              </div>
            </td>

            <td v-if="category === 'ticket_category'">
              <select
                v-if="!hasChildren(category, row.key)"
                :value="row.meta.parent_key || ''" style="min-width: 150px"
                @change="setParent(row, $event.target.value)"
              >
                <option value="">— top level —</option>
                <option
                  v-for="p in topLevelOptions(category, row.key)"
                  :key="p.key" :value="p.key"
                >
                  {{ p.label }}
                </option>
              </select>
              <!-- A row that's already a parent of something else can't
                   become a child itself (one level of nesting only —
                   see validateParentKey) — shown as plain text instead
                   of a picker that would just reject every choice. -->
              <span v-else class="muted small">— top level —</span>
            </td>

            <td v-if="category === 'ticket_category'">
              <select
                :value="row.meta.default_assignee_id || ''" style="min-width: 130px"
                @change="setDefaultAssignee(row, $event.target.value)"
              >
                <option value="">— none —</option>
                <option
                  v-for="e in refData.employees.filter((emp) => emp.active)"
                  :key="e.id" :value="e.id"
                >
                  {{ e.name }}
                </option>
              </select>
            </td>

            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Show the &quot;Ship this instrument&quot; quick-action on tickets in this category">
                <input
                  type="checkbox" :checked="!row.meta.hide_ship_button"
                  @change="toggleShipButton(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Show the &quot;Customer progress update&quot; card on tickets in this category">
                <input
                  type="checkbox" :checked="!row.meta.hide_progress_update"
                  @change="toggleProgressUpdate(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Show the Service Log and the Service needed notes on tickets in this category">
                <input
                  type="checkbox" :checked="!!row.meta.show_status_notes"
                  @change="toggleStatusNotes(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Show this category as its own queue on the Queue page's &quot;By category&quot; picker">
                <input
                  type="checkbox" :checked="!row.meta.hide_from_category_queue"
                  @change="toggleQueuePicker(row)"
                />
              </label>
            </td>
            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Auto-create one task from this ticket's own title as soon as it's created (e.g. &quot;AM Inbox Clearing&quot; arrives with a matching task already on it)">
                <input
                  type="checkbox" :checked="!!row.meta.auto_task_from_title"
                  @change="toggleAutoTaskFromTitle(row)"
                />
              </label>
            </td>
            <td v-if="category === 'ticket_category'">
              <label class="checkbox" title="Show the QC panel on tickets in this category">
                <input
                  type="checkbox" :checked="!row.meta.hide_qc"
                  @change="toggleQc(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_status'">
              <!-- Styled in styles.css (.status-category-checks), not inline: it needs a
                   mobile override (run single-line, let table-wrap's horizontal scroll
                   handle overflow) instead of the desktop wrapped/capped-width layout,
                   which on a narrow table column was squeezing every label onto its own
                   line and ballooning row height. -->
              <div class="status-category-checks">
                <label
                  v-for="cat in settings.active('ticket_category')" :key="cat.key"
                  class="checkbox"
                >
                  <input
                    type="checkbox"
                    :checked="!excludedCategoriesForStatusRow(row).includes(cat.key)"
                    @change="toggleStatusCategory(row, cat.key, $event.target.checked)"
                  />
                  <span class="small">{{ cat.label }}</span>
                </label>
                <label
                  class="checkbox status-shipping-check"
                  title="Offer this status on shipping tickets (Ship this instrument sub-tickets and other shipping jobs), whatever their category"
                >
                  <input
                    type="checkbox"
                    :checked="!row.meta.excluded_for_shipping"
                    @change="toggleStatusShipping(row, $event.target.checked)"
                  />
                  <span class="small">Shipping tickets</span>
                </label>
              </div>
            </td>

            <td v-if="category === 'ticket_status'">
              <label class="checkbox" title="Surface this status's tickets' tasks on techs' dashboards (My tasks)">
                <input
                  type="checkbox" :checked="!!row.meta.unlocks_tasks"
                  @change="toggleUnlocksTasks(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_status'">
              <input
                :value="row.meta.queue_group || ''" placeholder="Own box" style="width: 110px"
                title="Statuses with the same name share one box on the Queue (when sorted by Status), ordered together oldest Date of Order/Queue first."
                @change="saveQueueGroup(row, $event.target.value)"
              />
            </td>

            <td v-if="category === 'priority_tier'">
              <label class="checkbox" title="Pull this priority's tasks into their own separate box on the dashboard's My tasks card">
                <input
                  type="checkbox" :checked="!!row.meta.highlight_in_tasks"
                  @change="toggleHighlightTasks(row)"
                />
              </label>
            </td>

            <td v-if="category === 'priority_tier'">
              <label class="checkbox" title="Show this priority as a tag beside the ticket title on the Queue">
                <input
                  type="checkbox" :checked="!!row.meta.queue_flag"
                  @change="toggleQueueFlag(row)"
                />
              </label>
            </td>

            <td v-if="category === 'ticket_status' || category === 'vendor_status' || category === 'ticket_flag'">
              <div class="color-swatches" role="radiogroup" :aria-label="`Color for ${row.label}`">
                <button
                  v-for="c in STATUS_COLORS" :key="c.key" type="button"
                  :class="['color-swatch', { selected: (row.meta?.color || 'slate') === c.key }]"
                  :style="{ '--swatch': `var(--${c.key})` }"
                  role="radio" :aria-checked="(row.meta?.color || 'slate') === c.key"
                  :title="c.label" :aria-label="c.label"
                  @click="setStatusColor(row, c.key)"
                />
              </div>
            </td>

            <td class="nowrap">
              <button class="small" @click="reorder(row, -15)">↑</button>
              <button class="small" @click="reorder(row, 15)">↓</button>
            </td>
            <td class="right nowrap actions-col">
              <button class="small" @click="toggleRetired(row)">
                {{ row.retired ? 'Restore' : 'Retire' }}
              </button>
              <button class="small danger" @click="remove(row)">Delete</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="row" style="margin-top: 12px">
      <input
        v-model="newLabel[category]" placeholder="New value label"
        style="max-width: 280px" @keyup.enter="addValue(category)"
      />
      <select v-if="category === 'ticket_category'" v-model="newParentKey[category]" style="width: auto; max-width: 260px">
        <option value="">— top level —</option>
        <option v-for="p in topLevelOptions(category)" :key="p.key" :value="p.key">
          Under: {{ p.label }}
        </option>
      </select>
      <button @click="addValue(category)">Add</button>
    </div>
    </div>
  </div>
</template>

<style scoped>
/* Retire / Delete stay in view at the right edge when the table is wider
   than its box (Ticket categories has a lot of columns) and scrolls. */
.actions-col {
  position: sticky; right: 0;
  background: var(--surface);
  box-shadow: -8px 0 8px -8px rgba(0, 0, 0, 0.6);
}
</style>
