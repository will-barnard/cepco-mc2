<script setup>
/**
 * /settings shell: a grouped sidebar (settingsNav.js) beside whichever
 * section is open. Every section is its own child route, so each one can
 * be bookmarked and linked to directly.
 *
 * Phones (the same 960px breakpoint as the top nav): no sidebar beside the
 * content. /settings itself is the grouped list, full screen; a section
 * opens on its own with "← Settings" back to the list. On desktop, bare
 * /settings goes straight to General (router.js beforeEnter).
 *
 * Section components bring their own page-head (h1 + description), the
 * same as the older standalone pages that moved in here. Those still wrap
 * themselves in `.page`, which this shell already provides, so its
 * padding and width cap are neutralized for anything inside .settings-main.
 */
import { ref, computed } from 'vue';
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router';
import RefreshAppButton from '../../components/RefreshAppButton.vue';
import { filterSettingsNav } from './settingsNav';

const route = useRoute();
const router = useRouter();

const query = ref('');
const nav = computed(() => filterSettingsNav(query.value));
const isIndex = computed(() => route.name === 'settings');

// Enter in the search box opens the first match.
function openFirst() {
  const first = nav.value[0]?.items[0];
  if (!first) return;
  query.value = '';
  router.push({ name: first.route });
}
</script>

<template>
  <div class="page settings-shell" :class="{ 'is-index': isIndex }">
    <aside class="settings-nav">
      <h1 class="settings-title">Settings</h1>
      <input
        v-model="query" type="search" class="settings-search" placeholder="Find a setting"
        aria-label="Find a setting"
        @keydown.enter.prevent="openFirst" @keydown.esc="query = ''"
      />
      <nav aria-label="Settings sections">
        <div v-for="g in nav" :key="g.group" class="nav-group">
          <div class="nav-group-label">{{ g.group }}</div>
          <RouterLink
            v-for="it in g.items" :key="it.route" :to="{ name: it.route }"
            class="nav-item" active-class="active"
          >
            <span>{{ it.label }}</span>
            <span v-if="it.elsewhere" class="muted small" title="Opens that page">↗</span>
          </RouterLink>
        </div>
        <p v-if="!nav.length" class="muted small" style="margin: 8px 6px">
          Nothing matches "{{ query }}".
        </p>
      </nav>
      <div class="nav-foot">
        <RefreshAppButton compact />
      </div>
    </aside>

    <main class="settings-main">
      <RouterLink :to="{ name: 'settings' }" class="settings-back">← Settings</RouterLink>
      <!-- Keyed by path: the four value lists share one component, and
           switching between them should start clean (no leftover error,
           half-typed new value) rather than reuse the last one's state. -->
      <RouterView v-slot="{ Component }">
        <component :is="Component" :key="route.path" />
      </RouterView>
    </main>
  </div>
</template>

<style scoped>
.settings-shell {
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
  gap: 28px;
  align-items: start;
}

/* Sticks under the sticky top bar while a long section scrolls. */
.settings-nav {
  position: sticky; top: 76px;
  max-height: calc(100vh - 96px);
  overflow-y: auto;
  padding-right: 4px;
}
.settings-title { margin: 0 0 12px; }
.settings-search { width: 100%; margin-bottom: 10px; }

.nav-group { margin-top: 14px; }
.nav-group-label {
  font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase;
  color: var(--text-dim);
  margin: 0 8px 4px;
}
.nav-item {
  display: flex; justify-content: space-between; align-items: center; gap: 8px;
  padding: 6px 8px;
  border-radius: 6px;
  color: var(--text);
  text-decoration: none;
  font-size: 14px;
}
.nav-item:hover { background: var(--surface-2); }
.nav-item.active { background: var(--surface-2); color: var(--accent); font-weight: 600; }
.nav-foot {
  margin-top: 18px; padding-top: 12px;
  border-top: 1px solid var(--border);
}

.settings-back { display: none; margin-bottom: 12px; }

/* Older standalone pages living in here still wrap themselves in .page. */
.settings-main :deep(.page) { padding: 0; max-width: none; margin: 0; }

@media (max-width: 960px) {
  .settings-shell { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .settings-nav { position: static; max-height: none; overflow: visible; padding: 0; }
  .settings-shell:not(.is-index) .settings-nav { display: none; }
  .settings-shell.is-index .settings-main { display: none; }
  .settings-back { display: inline-block; }
  /* Bigger tap targets in the full-screen list. */
  .nav-item { padding: 12px 10px; font-size: 15px; border-bottom: 1px solid var(--border); border-radius: 0; }
  .nav-group-label { margin: 0 10px 2px; }
}
</style>
