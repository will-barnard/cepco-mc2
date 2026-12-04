<script setup>
/**
 * A ticket's flags as tags (migration 103), in Settings order, each in the
 * color picked for it in Settings -> Tickets -> Flags. Retired flags aren't
 * shown. Used by QueueCard.vue and TicketTable.vue.
 */
import { useSettings } from '../stores';

defineProps({ flags: { type: Array, default: () => [] } });
const settings = useSettings();
</script>

<template>
  <span
    v-for="f in settings.flagsOf(flags)" :key="f.key"
    class="tag flag-tag" :style="{ '--flag': `var(--${f.meta?.color || 'slate'})` }"
    :title="f.label"
  >{{ f.label }}</span>
</template>
