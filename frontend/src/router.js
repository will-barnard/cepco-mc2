import { createRouter, createWebHistory } from 'vue-router';
import { useAuth } from './stores';

const routes = [
  { path: '/login', name: 'login', component: () => import('./views/LoginView.vue'), meta: { public: true } },
  { path: '/', name: 'dashboard', component: () => import('./views/DashboardView.vue') },
  // Tickets + Queue merged into one page — the queue view
  // is the canonical list now, /tickets just redirects here (keeping the
  // query string, e.g. DashboardView.vue's status-filtered links).
  { path: '/tickets', redirect: (to) => ({ path: '/queue', query: to.query }) },
  // "+ New" consolidation: New ticket/New task/Parts & Supplies are one
  // tabbed page now (NewView.vue) -- /tickets/new keeps working as a
  // redirect (its default tab is New Ticket already, so no query needed)
  // for any old bookmark/link rather than 404ing.
  { path: '/tickets/new', redirect: '/new' },
  { path: '/new', name: 'new', component: () => import('./views/NewView.vue') },
  { path: '/queue', name: 'queue', component: () => import('./views/QueueView.vue') },
  { path: '/tickets/:id', name: 'ticket', component: () => import('./views/TicketDetailView.vue'), props: true },
  { path: '/estimates', name: 'estimates', component: () => import('./views/EstimatesView.vue') },
  { path: '/estimates/new', name: 'estimate-new', component: () => import('./views/EstimateNewView.vue') },
  { path: '/estimates/:id', name: 'estimate', component: () => import('./views/EstimateDetailView.vue'), props: true },
  { path: '/progress-updates', name: 'progress-updates', component: () => import('./views/ProgressUpdatesView.vue') },
  {
    path: '/progress-updates/:id', name: 'progress-update',
    component: () => import('./views/ProgressUpdateDetailView.vue'), props: true,
  },
  { path: '/customers', name: 'customers', component: () => import('./views/CustomersView.vue') },
  {
    path: '/customers/xero-backfill', name: 'xero-backfill',
    component: () => import('./views/XeroBackfillView.vue'), meta: { admin: true },
  },
  {
    path: '/customers/xero-duplicates', name: 'xero-duplicates',
    component: () => import('./views/XeroDuplicatesView.vue'), meta: { admin: true },
  },
  // Fleet + inventory are one page now (migration 072): the old fleet is
  // inventory filtered to "not for sale", and the restoration queue is a
  // tab on the same page. /fleet keeps working for old bookmarks.
  { path: '/fleet', redirect: { path: '/inventory', query: { status: 'not_for_sale' } } },
  { path: '/inventory', name: 'inventory', component: () => import('./views/InventoryView.vue') },
  { path: '/inventory/new', name: 'inventory-purchase-new', component: () => import('./views/InventoryPurchaseNewView.vue') },
  // Every instrument -- a customer's or the shop's -- has one page.
  // Inventory links from before keep working.
  {
    path: '/instruments/:id(\\d+)', name: 'instrument',
    component: () => import('./views/InstrumentDetailView.vue'), props: true,
  },
  {
    path: '/inventory/:id(\\d+)', name: 'inventory-item',
    redirect: (to) => ({ name: 'instrument', params: { id: to.params.id } }),
  },
  // Find an instrument: every instrument by what its tag
  // says -- the model, the customer, or the customer's name for it.
  { path: '/find', name: 'find', component: () => import('./views/FindView.vue') },
  { path: '/fleet/calendar', name: 'fleet-calendar', component: () => import('./views/RentalCalendarView.vue') },
  { path: '/hours', name: 'hours', component: () => import('./views/HoursView.vue') },
  { path: '/ceppys', name: 'ceppys', component: () => import('./views/CeppysView.vue') },
  { path: '/lunch', name: 'friday-lunch', component: () => import('./views/FridayLunchView.vue') },
  // Blog (migration 106): the Workshop Blog on Shopify, written from MC2.
  { path: '/blog', name: 'blog', component: () => import('./views/BlogView.vue'), meta: { admin: true } },
  // Instagram catch-up (migration 108): old Instagram posts -> blog drafts.
  { path: '/blog/instagram', name: 'blog-instagram', component: () => import('./views/BlogInstagramView.vue'), meta: { admin: true } },
  {
    path: '/blog/:id(new|\\d+)', name: 'blog-post',
    component: () => import('./views/BlogPostView.vue'), meta: { admin: true },
  },
  { path: '/account', name: 'account', component: () => import('./views/AccountView.vue') },
  // Settings: one shell (grouped sidebar) with every section as a child
  // route -- see views/settings/SettingsLayout.vue and settingsNav.js. The
  // older standalone pages kept their paths and names, so existing links
  // still land in the right place. meta.admin on the parent covers every
  // child (vue-router merges meta down).
  {
    path: '/settings',
    component: () => import('./views/settings/SettingsLayout.vue'),
    meta: { admin: true },
    children: [
      {
        // Bare /settings: the section list on a phone; desktop goes straight
        // to General (same 960px breakpoint as the layout and top nav).
        path: '', name: 'settings',
        component: () => import('./views/settings/SettingsIndex.vue'),
        beforeEnter: () => (window.matchMedia('(min-width: 961px)').matches
          ? { name: 'settings-general', replace: true } : true),
      },
      { path: 'general', name: 'settings-general', component: () => import('./views/settings/SettingsGeneral.vue') },
      { path: 'staff', name: 'settings-staff', component: () => import('./views/settings/SettingsStaff.vue') },
      {
        path: 'ticket-categories', name: 'settings-ticket-categories',
        component: () => import('./views/settings/SettingsValueList.vue'),
        props: { category: 'ticket_category', title: 'Ticket categories' },
      },
      {
        path: 'ticket-statuses', name: 'settings-ticket-statuses',
        component: () => import('./views/settings/SettingsValueList.vue'),
        props: { category: 'ticket_status', title: 'Ticket statuses' },
      },
      {
        path: 'priority-tiers', name: 'settings-priority-tiers',
        component: () => import('./views/settings/SettingsValueList.vue'),
        props: { category: 'priority_tier', title: 'Priority tiers' },
      },
      {
        // Migration 103: Lite, Custom Shop, Follow Up, and whatever's added.
        path: 'ticket-flags', name: 'settings-ticket-flags',
        component: () => import('./views/settings/SettingsValueList.vue'),
        props: {
          category: 'ticket_flag',
          title: 'Ticket flags',
          description: 'Checkboxes beside Priority on every ticket, each with a tag and a Queue quick filter. '
            + "Retire a flag you're done with to hide it everywhere — tickets keep it, so restoring brings it back.",
        },
      },
      {
        path: 'tech-levels', name: 'settings-tech-levels',
        component: () => import('./views/settings/SettingsValueList.vue'),
        props: { category: 'tech_level', title: 'Tech levels' },
      },
      { path: 'ticket-naming', name: 'ticket-naming', component: () => import('./views/TicketNamingView.vue') },
      { path: 'recurring-tickets', name: 'recurring-tickets', component: () => import('./views/RecurringTicketsView.vue') },
      { path: 'qc-templates', name: 'qc-templates', component: () => import('./views/QcTemplatesView.vue') },
      { path: 'procedures', name: 'procedures', component: () => import('./views/ProceduresView.vue') },
      { path: 'queue-split', name: 'settings-queue-split', component: () => import('./views/settings/SettingsQueueSplit.vue') },
      { path: 'instrument-models', name: 'instrument-models', component: () => import('./views/InstrumentModelsView.vue') },
      { path: 'instrument-defaults', name: 'instrument-defaults', component: () => import('./views/InstrumentDefaultsView.vue') },
      { path: 'inventory-audit', name: 'settings-inventory-audit', component: () => import('./views/settings/SettingsInventoryAudit.vue') },
      { path: 'vendors', name: 'settings-vendors', component: () => import('./views/settings/SettingsVendors.vue') },
      { path: 'shopify-orders', name: 'shopify-orders', component: () => import('./views/ShopifyOrdersView.vue') },
      { path: 'xero', name: 'settings-xero', component: () => import('./views/settings/SettingsXero.vue') },
    ],
  },
  // Public: opened from the confirm/decline link in a customer-quote
  // email (backend/src/templates/quoteEmail.js). `alwaysPublic` keeps the
  // guard below from bouncing a *signed-in* employee previewing their own
  // link back to the dashboard the way every other `meta.public` route does.
  {
    path: '/quote/:token', name: 'quote-confirm',
    component: () => import('./views/QuoteConfirmView.vue'),
    props: true, meta: { public: true, alwaysPublic: true },
  },
  // Public: opened from the "View full progress update" link in a
  // progress-update email (backend/src/templates/progressUpdateEmail.js).
  // Same alwaysPublic reasoning as /quote/:token above.
  {
    path: '/progress-update/:token', name: 'progress-update-view',
    component: () => import('./views/ProgressUpdatePublicView.vue'),
    props: true, meta: { public: true, alwaysPublic: true },
  },
  // Legacy alias — pre-rename (migration 046) emails already
  // sent to customers link to /status-report/:token. Those links live in
  // real inboxes indefinitely, so this path keeps resolving to the same
  // (renamed) public view rather than 404ing on an old email.
  {
    path: '/status-report/:token', name: 'status-report-view-legacy',
    component: () => import('./views/ProgressUpdatePublicView.vue'),
    props: true, meta: { public: true, alwaysPublic: true },
  },
  { path: '/:pathMatch(.*)*', redirect: '/' },
];

const router = createRouter({
  history: createWebHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 }),
});

router.beforeEach(async (to) => {
  const auth = useAuth();
  if (!auth.ready) await auth.load();

  if (!to.meta.public && !auth.signedIn) {
    return { name: 'login', query: { next: to.fullPath } };
  }
  if (to.meta.public && auth.signedIn && !to.meta.alwaysPublic) return { name: 'dashboard' };
  if (to.meta.admin && !auth.isAdmin) return { name: 'dashboard' };
  return true;
});

export default router;
