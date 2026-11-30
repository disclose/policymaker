<script setup lang="ts">
import BrandMark from '@/components/BrandMark.vue'
import ProgressSteps from '@/components/ProgressSteps.vue'
import ThemeToggle from '@/components/ThemeToggle.vue'
</script>

<template>
  <div class="app-shell">
    <header class="header">
      <RouterLink class="header-brand" to="/policymaker" aria-label="Policymaker home">
        <BrandMark />
        <span class="header-title">policymaker<span>.disclose.io</span></span>
      </RouterLink>
      <div class="header-actions">
        <ThemeToggle />
      </div>
    </header>
    <div class="layout">
      <aside class="sidebar">
        <ProgressSteps />
      </aside>
      <main class="main">
        <div class="content-shell">
          <RouterView />
        </div>
      </main>
    </div>
    <footer class="footer">
      &copy; Copyright {{ new Date().getFullYear() }} The
      <a href="https://disclose.io">disclose.io</a> Project - Made with ♥️ by Jeremy Manoto and Casey Ellis.
    </footer>
  </div>
</template>
