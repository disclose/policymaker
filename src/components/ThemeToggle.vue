<script setup lang="ts">
import { onMounted, ref } from 'vue'

type Theme = 'dark' | 'light'

// Light is the default. The choice lives in memory for the visit only: Policymaker keeps no
// browser storage, so a reload returns to light.
const theme = ref<Theme>('light')

onMounted(() => {
  const chosen = document.documentElement.dataset.theme
  if (chosen === 'dark' || chosen === 'light') theme.value = chosen
})

function toggle(): void {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = theme.value
}
</script>

<template>
  <button
    class="theme-toggle"
    type="button"
    :aria-label="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
    :title="theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'"
    @click="toggle"
  >
    <span aria-hidden="true">{{ theme === 'dark' ? '☾' : '☀' }}</span>
  </button>
</template>
