<script setup>
/**
 * Settings -> Xero: the same XeroSyncPanel.vue the Customers page opens from
 * its "Xero sync" button, plus the two review tools. Those stay at
 * /customers/xero-* -- they're customer-record work -- and are linked here.
 */
import { RouterLink } from 'vue-router';
import XeroSyncPanel from '../../components/XeroSyncPanel.vue';
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1 style="margin-bottom: 4px">Xero</h1>
        <p class="muted small" style="margin: 0">
          Two-way customer sync with Xero, and the tools for cleaning up after it.
        </p>
      </div>
      <div class="row">
        <RouterLink class="btn small" to="/customers/xero-backfill">Backfill review →</RouterLink>
        <RouterLink class="btn small" to="/customers/xero-duplicates">Duplicate review →</RouterLink>
      </div>
    </div>
    <div class="card">
      <XeroSyncPanel />
    </div>
  </div>
</template>
