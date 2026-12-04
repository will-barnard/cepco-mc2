/**
 * The Settings sidebar: groups, the sections in each, and the extra words
 * "Find a setting" matches on (labels and group names are searched too).
 * Every `route` is a child route of /settings in router.js, except entries
 * with `elsewhere: true`, which link out to a feature page whose admin
 * controls live with the feature (Ceppys, Friday Lunch) -- listed here so
 * they're findable, not moved.
 */
export const SETTINGS_NAV = [
  {
    group: 'Shop',
    items: [
      { route: 'settings-general', label: 'General', keywords: 'labor rate hourly estimates default status new tickets' },
      { route: 'settings-staff', label: 'Staff accounts', keywords: 'employees users people roles passwords initials chores dashboard admin junior senior' },
    ],
  },
  {
    group: 'Tickets',
    items: [
      { route: 'settings-ticket-categories', label: 'Categories', keywords: 'ticket category sub-category parent default assignee ship button qc progress update service log auto task' },
      { route: 'settings-ticket-statuses', label: 'Statuses', keywords: 'ticket status color unlocks tasks queue section applies to' },
      { route: 'settings-priority-tiers', label: 'Priority tiers', keywords: 'priority rush lite highlight queue flag' },
      { route: 'settings-tech-levels', label: 'Tech levels', keywords: 'technician level skill' },
      { route: 'settings-ticket-flags', label: 'Flags', keywords: 'flag tag lite custom shop follow up quick filter' },
      { route: 'ticket-naming', label: 'Naming', keywords: 'ticket naming title template' },
      { route: 'recurring-tickets', label: 'Recurring tickets', keywords: 'daily weekly chores rotation sweep schedule' },
      { route: 'qc-templates', label: 'QC templates', keywords: 'quality control checklist rounds' },
      { route: 'procedures', label: 'Standard procedures', keywords: 'estimates catalog price hours' },
      { route: 'settings-queue-split', label: 'Queue split view', keywords: 'queue right column statuses' },
    ],
  },
  {
    group: 'Instruments and inventory',
    items: [
      { route: 'instrument-models', label: 'Instrument models', keywords: 'model catalog brand rhodes wurlitzer mark keys attributes' },
      { route: 'instrument-defaults', label: 'Default assignments', keywords: 'default technicians instrument type assign' },
      { route: 'settings-inventory-audit', label: 'Inventory audit', keywords: 'audit stock count checkbox' },
    ],
  },
  {
    group: 'Parts and supplies',
    items: [
      { route: 'settings-vendors', label: 'Vendors and categories', keywords: 'parts supplies vendor category merge fabricators other' },
    ],
  },
  {
    group: 'Integrations',
    items: [
      { route: 'shopify-orders', label: 'Shopify orders', keywords: 'shopify webhook orders tag rules restoration default category' },
      { route: 'settings-xero', label: 'Xero', keywords: 'xero sync accounting contacts backfill duplicates schedule' },
    ],
  },
  {
    group: 'Shop life',
    items: [
      { route: 'ceppys', label: 'Ceppys', keywords: 'awards nominations digest email', elsewhere: true },
      { route: 'friday-lunch', label: 'Friday Lunch', keywords: 'lunch voting ranked choice', elsewhere: true },
    ],
  },
];

// Case-insensitive, every word must match somewhere in label/keywords/group.
export function filterSettingsNav(query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return SETTINGS_NAV;
  return SETTINGS_NAV
    .map((g) => ({
      ...g,
      items: g.items.filter((it) => {
        const hay = `${it.label} ${it.keywords || ''} ${g.group}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      }),
    }))
    .filter((g) => g.items.length);
}
