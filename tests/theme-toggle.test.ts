import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'

import ThemeToggle from '@/components/ThemeToggle.vue'

// Storage-free by construction: scripts/check-architecture.ts fails the build if any source
// file under src/ mentions browser storage, so the choice can only live in memory.
describe('ThemeToggle', () => {
  afterEach(() => {
    delete document.documentElement.dataset.theme
  })

  it('switches the page theme on each click and names the next action', async () => {
    document.documentElement.dataset.theme = 'dark'
    const wrapper = mount(ThemeToggle)
    await nextTick()
    const button = wrapper.get('button')
    expect(button.attributes('aria-label')).toBe('Switch to light theme')

    await button.trigger('click')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(button.attributes('aria-label')).toBe('Switch to dark theme')

    await button.trigger('click')
    expect(document.documentElement.dataset.theme).toBe('dark')
    expect(button.attributes('aria-label')).toBe('Switch to light theme')
  })

  it('starts from a theme already set on the page', async () => {
    document.documentElement.dataset.theme = 'light'
    const wrapper = mount(ThemeToggle)
    await nextTick()
    expect(wrapper.get('button').attributes('aria-label')).toBe('Switch to dark theme')
  })

  it('defaults to light and sets nothing until the visitor asks', async () => {
    const wrapper = mount(ThemeToggle)
    await nextTick()
    expect(document.documentElement.dataset.theme).toBeUndefined()
    expect(wrapper.get('button').attributes('aria-label')).toBe('Switch to dark theme')
  })
})
