<script setup>
import { ref, computed, onMounted, watch } from 'vue';
import { RouterLink } from 'vue-router';
import api from '../api';
import { useAuth, useSettings } from '../stores';
import TicketTable from '../components/TicketTable.vue';
import { progressOf, progressStyle } from '../progress';
import PartsOrdersPanel from '../components/PartsOrdersPanel.vue';
import ShopifyBadge from '../components/ShopifyBadge.vue';
import RestorationIntakePanel from '../components/RestorationIntakePanel.vue';

const auth = useAuth();
const settings = useSettings();

const summary = ref(null);
const myTickets = ref([]);
const unassigned = ref([]);
const departing = ref([]);
const loading = ref(true);

// Same shop-local "today" the rental calendar and the /rentals/departing
// query use.
const shopToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date());

function daysUntil(dateStr) {
  const asLocal = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  return Math.round((asLocal(dateStr) - asLocal(shopToday)) / 86400000);
}
function departureLabel(dateStr) {
  const n = daysUntil(dateStr);
  if (n <= 0) return 'Leaves today';
  if (n === 1) return 'Leaves tomorrow';
  return `Leaves in ${n} days`;
}

// "In-Progress Tickets" and "Unassigned" both paginate independently —
// neither list is capped at a fixed size anymore (they used to just
// silently drop anything past 15/10), backed by GET /tickets' offset
// support and the X-Total-Count header api.js exposes as .totalCount (see
// routes/tickets.js and api.js). Page size kept at the old "Assigned to
// me" limit so the common case (few enough tickets to fit on one page)
// looks exactly like it used to.
const MINE_PAGE_SIZE = 15;
const UNASSIGNED_PAGE_SIZE = 10;

const minePage = ref(1);
const mineTotal = ref(0);
const unassignedPage = ref(1);
const unassignedTotal = ref(0);

const minePageCount = computed(() => Math.max(1, Math.ceil(mineTotal.value / MINE_PAGE_SIZE)));
const unassignedPageCount = computed(() => Math.max(1, Math.ceil(unassignedTotal.value / UNASSIGNED_PAGE_SIZE)));

// "To-Dos" (replaces the old "My tasks"/"Priority tasks" pair, per the
// boss's dashboard-layout note) -- yours, not shop-wide: today's Daily
// To-Do's (category 'daily_todo', which already auto-archives itself at
// end of day -- see recurringTickets.js -- so "open" here already means
// "today's") assigned to you, plus your own tickets sitting at whichever
// priority tier(s) Settings -> Priority tiers has flagged "Highlight in
// tasks" (stores.js's highlightTasksForPriority meta -- expedited_sos and
// high_priority by default, admin-addable).
//
// Two levels, same as the old "My tasks"/"Priority tasks" this replaced:
// the individual open checklist items (ticket_tasks rows) assigned to you
// on a qualifying ticket, WITH their inline done-checkbox restored (Will
// -- "I made the ticket a daily to do and high priority and I'm not
// seeing the tasks", after an earlier pass here dropped task-level rows
// down to just a ticket-level line); and, falling back to the ticket
// itself, any qualifying ticket that doesn't already have one of your
// tasks representing it above -- e.g. nothing's been broken into tasks
// yet, or the only open tasks on it are someone else's.
const dailyTodoTickets = ref([]);
const priorityTickets = ref([]);
const dailyTodoTasks = ref([]);
const priorityTasks = ref([]);
// Standalone tasks assigned to you -- the "+ New" page's New Task tab
// (migration 054): no ticket_id, so no category or priority either, which
// is why neither group above can ever claim one.
const ticketlessTasks = ref([]);

const flaggedPriorityKeys = computed(() => (settings.data.priority_tier || [])
  .filter((r) => r.meta?.highlight_in_tasks)
  .map((r) => r.key));

async function loadPriorityAndTodos() {
  // settings.load() is a no-op once loaded (stores.js), but on a fresh
  // page load this view's onMounted can win the race against App.vue's
  // own (unawaited) settings.load(true) -- without this, flaggedPriorityKeys
  // reads an empty priority_tier list, the flagged-priority fetch below
  // gets skipped for this mount's entire lifetime, and priority tickets
  // stay missing until the next time this component happens to remount.
  await settings.load();
  const mine = { technician_id: auth.user.id };
  const [dailyTodos, flagged, myTasks] = await Promise.all([
    api.get('/tickets', { category: 'daily_todo', ...mine }),
    flaggedPriorityKeys.value.length
      ? api.get('/tickets', { priority: flaggedPriorityKeys.value.join(','), ...mine })
      : Promise.resolve([]),
    // Same GET /tasks the old "My tasks" used (technician_id + unlocked_only
    // + done=false -- open, assigned to you, and the ticket's current
    // status actually surfaces tasks per Settings -> Ticket statuses), just
    // filtered into these two groups below instead of shown as one flat list.
    api.get('/tasks', { technician_id: auth.user.id, unlocked_only: 'true', done: 'false' }),
  ]);
  const flaggedKeys = new Set(flaggedPriorityKeys.value);

  // Daily To-Do's tasks take this group first; a task that's both (its
  // ticket is a Daily To-Do at a flagged priority) shows once, here --
  // same dedupe convention the ticket-level lists below already use.
  dailyTodoTasks.value = myTasks.filter((t) => t.category_key === 'daily_todo');
  const dailyTodoTaskTicketIds = new Set(dailyTodoTasks.value.map((t) => t.ticket_id));
  priorityTasks.value = myTasks.filter(
    (t) => t.category_key !== 'daily_todo' && flaggedKeys.has(t.priority_key),
  );
  const priorityTaskTicketIds = new Set(priorityTasks.value.map((t) => t.ticket_id));
  // Disjoint from both groups above by construction: those two filter on
  // a ticket's category/priority, and a ticket-less task has neither.
  ticketlessTasks.value = myTasks.filter((t) => t.ticket_id === null);

  // A finished job (status meta.terminal, e.g. 'done') is done, not
  // outstanding -- exclude it even though nothing ever archived it. A
  // ticket already represented by one of your tasks above doesn't also
  // need its own fallback line here.
  dailyTodoTickets.value = dailyTodos.filter(
    (t) => !settings.isTerminalStatus(t.status_key) && !dailyTodoTaskTicketIds.has(t.id),
  );
  const seen = new Set(dailyTodoTickets.value.map((t) => t.id));
  priorityTickets.value = flagged.filter((t) => {
    if (seen.has(t.id) || priorityTaskTicketIds.has(t.id) || settings.isTerminalStatus(t.status_key)) {
      return false;
    }
    seen.add(t.id);
    return true;
  });
}

// Same PATCH the ticket detail page's own task checkboxes use -- checking
// one off from the dashboard is exactly the same action, just from a
// different screen.
async function toggleTodoTask(task) {
  await api.patch(`/tasks/${task.id}`, { done: !task.done });
  await loadPriorityAndTodos();
}

// "In-Progress Tickets" (replaces "Assigned to me") -- yours, not
// shop-wide: defaults to just what you're actually working (In Progress +
// QC) -- everything else assigned to you is either not started yet or
// already past QC, neither of which needs to occupy this list every day.
// mineShowAll flips it back to everything assigned to you regardless of
// status. routes/tickets.js's `status` filter accepts a comma-separated
// list (ANY($n)) for exactly this. QC is pulled visually to the top via
// TicketTable's highlightStatus prop -- riding the existing technician-
// scoped queue order (st.sort_order DESC, same convention every other
// queue view in this app already uses) rather than forcing it independent
// of Settings -> Ticket statuses, since unlike the shop-wide overview this
// replaced, a paginated per-tech list can't cheaply concatenate two
// separately-fetched, independently-paginated result sets.
// Starting point comes from the person's own Account setting
// (employees.dashboard_show_all_tickets, migration 073); the button on the
// card still flips it for this visit without changing the setting.
const mineShowAll = ref(!!auth.user?.dashboard_show_all_tickets);

async function loadMine() {
  const rows = await api.get('/tickets', {
    technician_id: auth.user.id,
    ...(mineShowAll.value ? {} : { status: 'in_progress,qc' }),
    limit: MINE_PAGE_SIZE,
    offset: (minePage.value - 1) * MINE_PAGE_SIZE,
  });
  myTickets.value = rows;
  mineTotal.value = rows.totalCount ?? rows.length;
}

async function loadUnassigned() {
  const rows = await api.get('/tickets', {
    technician_id: 'unassigned',
    limit: UNASSIGNED_PAGE_SIZE,
    offset: (unassignedPage.value - 1) * UNASSIGNED_PAGE_SIZE,
  });
  unassigned.value = rows;
  unassignedTotal.value = rows.totalCount ?? rows.length;
}

// Re-fetch (not client-side re-slice) on page change — each page is its own
// GET /tickets call, same pattern as everywhere else in the app that reads
// from the server rather than holding a full unpaginated list in memory.
watch(minePage, loadMine);
watch(unassignedPage, loadUnassigned);
// Toggling the filter changes what "page 1" even means, so reset there
// rather than keeping whatever page the filtered list happened to be on.
watch(mineShowAll, () => {
  minePage.value = 1;
  loadMine();
});

// Blog photo posts still waiting for their write-up (migration 106) --
// admins only, like the Blog page. A Shopify/blog hiccup never blocks the
// dashboard.
const blogNeedsCopy = ref(0);

onMounted(async () => {
  if (auth.isAdmin) {
    api.get('/blog/needs-copy-count').then((r) => { blogNeedsCopy.value = r.count; }).catch(() => {});
  }
  await Promise.all([
    api.get('/tickets/summary').then((s) => { summary.value = s; }),
    loadPriorityAndTodos(),
    loadMine(),
    loadUnassigned(),
    // Rental departures are an admin-only headline — skip
    // the request entirely for everyone else.
    auth.isAdmin ? api.get('/rentals/departing', { within_days: 7 }).then((r) => { departing.value = r; }) : null,
  ]);
  loading.value = false;
});
</script>

<template>
  <div class="page">
    <div class="page-head">
      <h1>Shop overview</h1>
      <div class="row nowrap">
        <!-- Consolidated: New ticket/New task/Parts & Supplies are one
             tabbed page now (NewView.vue). -->
        <RouterLink to="/new" class="btn primary">+ New…</RouterLink>
      </div>
    </div>

    <div v-if="loading" class="empty">Loading…</div>

    <template v-else>
      <!-- Restoration sales from Shopify waiting on a reviewer (migration
           100). Renders nothing unless you're a reviewer with work to do. -->
      <RestorationIntakePanel />

      <div v-if="auth.isAdmin && blogNeedsCopy" class="card" style="margin-bottom: 24px; border-color: var(--amber)">
        <div class="row" style="justify-content: space-between; align-items: center">
          <div>
            <strong>{{ blogNeedsCopy }} blog post{{ blogNeedsCopy === 1 ? '' : 's' }} need{{ blogNeedsCopy === 1 ? 's' : '' }} copy</strong>
            <div class="muted small">Photos are up — the write-up is still to do.</div>
          </div>
          <RouterLink :to="{ name: 'blog', query: { filter: 'needs_copy' } }" class="btn small">Write {{ blogNeedsCopy === 1 ? 'it' : 'them' }} →</RouterLink>
        </div>
      </div>

      <div
        v-if="auth.isAdmin && departing.length" class="card"
        style="margin-bottom: 24px; border-color: var(--amber)"
      >
        <h2>Rentals departing soon</h2>
        <ul class="timeline">
          <li v-for="r in departing" :key="r.id">
            <strong>
              <template v-if="r.instrument_nickname">{{ r.instrument_nickname }} · </template>{{ r.instrument_family }}<template v-if="r.instrument_model"> {{ r.instrument_model }}</template>
            </strong>
            <span :class="['pill', daysUntil(r.start_date) <= 1 ? 'red' : 'amber']" style="margin-left: 8px">
              {{ departureLabel(r.start_date) }}
            </span>
            <div v-if="r.renter" class="muted small">{{ r.renter }}</div>
          </li>
        </ul>
        <RouterLink :to="{ name: 'fleet-calendar' }" class="small">View rental calendar →</RouterLink>
      </div>

      <div class="grid cols-3" style="margin-bottom: 24px">
        <div class="card stat">
          <div class="value">{{ summary.totals.open_tickets }}</div>
          <div class="label">Open tickets</div>
        </div>
        <div class="card stat">
          <div class="value">{{ Number(summary.totals.hours_this_week).toFixed(1) }}</div>
          <div class="label">Hours logged this week</div>
        </div>
        <div class="card stat">
          <div class="value">{{ summary.totals.unassigned }}</div>
          <div class="label">Unassigned</div>
        </div>
      </div>

      <div class="card" style="margin-bottom: 24px">
        <h2>By status</h2>
        <div class="row">
          <RouterLink
            v-for="s in summary.by_status" :key="s.key"
            :to="{ name: 'queue', query: { status: s.key } }"
            class="btn small"
          >
            <span :class="['pill', settings.colorFor(s.key)]">{{ s.label }}</span>
            <strong style="margin-left: 8px">{{ s.count }}</strong>
          </RouterLink>
        </div>
      </div>

      <div
        v-if="dailyTodoTickets.length || priorityTickets.length
          || dailyTodoTasks.length || priorityTasks.length || ticketlessTasks.length"
        class="card"
        style="margin-bottom: 24px; border-color: var(--red)"
      >
        <h2>To-Dos</h2>
        <p class="muted small" style="margin: 0 0 10px">
          Yours — today's Daily To-Do's, plus anything of yours at a priority level flagged to
          stand out (Settings → Priority tiers), plus any standalone tasks assigned to you.
        </p>
        <template v-if="dailyTodoTasks.length || dailyTodoTickets.length">
          <p class="muted small" style="margin: 0 0 10px"><strong>Daily To-Do's</strong></p>
          <ul class="checklist">
            <li v-for="task in dailyTodoTasks" :key="`task-${task.id}`">
              <input type="checkbox" :checked="task.done" @change="toggleTodoTask(task)" />
              <div style="flex: 1; min-width: 0">
                <RouterLink :to="{ name: 'ticket', params: { id: task.ticket_id } }">
                  {{ task.title }}
                </RouterLink>
                <div class="muted small">{{ task.ticket_title }}</div>
              </div>
            </li>
            <!-- A qualifying ticket with none of your tasks representing it
                 yet (nothing broken out into tasks, or its open tasks are
                 someone else's) -- same fallback the old "Priority tasks"
                 card used, just extended to Daily To-Do's too. -->
            <li
              v-for="t in dailyTodoTickets" :key="t.id"
              :class="{ 'progress-fill': progressOf(t) !== null }" :style="progressStyle(t)"
            >
              <div style="flex: 1; min-width: 0">
                <ShopifyBadge v-if="t.shopify_order_id" :order-name="t.ticket_name" />
                <RouterLink :to="{ name: 'ticket', params: { id: t.id } }">{{ t.title }}</RouterLink>
                <span v-if="progressOf(t) !== null" class="small progress-pct" style="margin-left: 6px">
                  {{ progressOf(t) }}%
                </span>
                <div class="muted small">
                  <span :class="['pill', settings.colorFor(t.status_key)]">
                    {{ t.status_label || t.status_label_snapshot }}
                  </span>
                  <template v-if="t.technicians?.length">
                    · {{ t.technicians.map((x) => x.name).join(', ') }}
                  </template>
                </div>
              </div>
            </li>
          </ul>
        </template>
        <template v-if="priorityTasks.length || priorityTickets.length">
          <p class="muted small" style="margin: 14px 0 10px"><strong>Priority</strong></p>
          <ul class="checklist">
            <li v-for="task in priorityTasks" :key="`task-${task.id}`">
              <input type="checkbox" :checked="task.done" @change="toggleTodoTask(task)" />
              <div style="flex: 1; min-width: 0">
                <RouterLink :to="{ name: 'ticket', params: { id: task.ticket_id } }">
                  {{ task.title }}
                </RouterLink>
                <div class="muted small">{{ task.ticket_title }} · {{ task.priority_label }}</div>
              </div>
            </li>
            <li
              v-for="t in priorityTickets" :key="t.id"
              :class="{ 'progress-fill': progressOf(t) !== null }" :style="progressStyle(t)"
            >
              <div style="flex: 1; min-width: 0">
                <ShopifyBadge v-if="t.shopify_order_id" :order-name="t.ticket_name" />
                <RouterLink :to="{ name: 'ticket', params: { id: t.id } }">{{ t.title }}</RouterLink>
                <span v-if="progressOf(t) !== null" class="small progress-pct" style="margin-left: 6px">
                  {{ progressOf(t) }}%
                </span>
                <div class="muted small">
                  {{ t.category_label || t.category_label_snapshot }} · {{ t.priority_label || t.priority_label_snapshot }}
                  <span :class="['pill', settings.colorFor(t.status_key)]" style="margin-left: 4px">
                    {{ t.status_label || t.status_label_snapshot }}
                  </span>
                </div>
              </div>
            </li>
          </ul>
        </template>
        <template v-if="ticketlessTasks.length">
          <p class="muted small" style="margin: 14px 0 10px"><strong>Tasks</strong></p>
          <ul class="checklist">
            <li v-for="task in ticketlessTasks" :key="`task-${task.id}`">
              <input type="checkbox" :checked="task.done" @change="toggleTodoTask(task)" />
              <div style="flex: 1; min-width: 0">
                {{ task.title }}
                <div class="muted small">Not tied to a ticket</div>
              </div>
            </li>
          </ul>
        </template>
      </div>

      <!-- Settings -> Staff accounts' "Parts on dashboard" checkbox
           (employees.show_parts_on_dashboard, migration 058) -- same
           PartsOrdersPanel.vue the "+ New" page's Parts/Supplies tab uses, in
           `compact` mode: no filter or top "new order" form, but rows are
           editable and each vendor box has its "+ Add". -->
      <div v-if="auth.user.show_parts_on_dashboard" class="card" style="margin-bottom: 24px">
        <div class="row" style="margin-bottom: 12px">
          <h2 style="margin: 0">Parts / Supplies</h2>
          <div class="spacer" />
          <RouterLink to="/new?tab=parts" class="small">Add an order →</RouterLink>
        </div>
        <PartsOrdersPanel compact />
      </div>

      <div class="card" style="margin-bottom: 24px">
        <div class="row" style="margin-bottom: 12px">
          <h2 style="margin: 0">In-Progress Tickets</h2>
          <div class="spacer" />
          <button class="small" @click="mineShowAll = !mineShowAll">
            {{ mineShowAll ? 'Show in-progress & QC only' : 'Show all' }}
          </button>
        </div>
        <p class="muted small" style="margin: 0 0 10px">
          <template v-if="mineShowAll">Everything assigned to you.</template>
          <template v-else>
            Assigned to you, In Progress or in QC — QC pulled to the top and highlighted.
          </template>
        </p>
        <TicketTable
          :tickets="myTickets" group-by-status highlight-status="qc" show-progress
          empty-text="Nothing assigned to you right now."
        />
        <div v-if="mineTotal > MINE_PAGE_SIZE" class="row" style="align-items: center; margin-top: 10px">
          <button class="small" :disabled="minePage <= 1" @click="minePage -= 1">‹ Prev</button>
          <span class="muted small">Page {{ minePage }} of {{ minePageCount }} · {{ mineTotal }} ticket(s)</span>
          <button class="small" :disabled="minePage >= minePageCount" @click="minePage += 1">Next ›</button>
        </div>
      </div>

      <div class="card">
        <h2>Unassigned</h2>
        <TicketTable :tickets="unassigned" group-by-status show-progress empty-text="Every ticket has a tech." />
        <div v-if="unassignedTotal > UNASSIGNED_PAGE_SIZE" class="row" style="align-items: center; margin-top: 10px">
          <button class="small" :disabled="unassignedPage <= 1" @click="unassignedPage -= 1">‹ Prev</button>
          <span class="muted small">
            Page {{ unassignedPage }} of {{ unassignedPageCount }} · {{ unassignedTotal }} ticket(s)
          </span>
          <button class="small" :disabled="unassignedPage >= unassignedPageCount" @click="unassignedPage += 1">
            Next ›
          </button>
        </div>
      </div>
    </template>
  </div>
</template>
