import { afterEach, vi } from 'vitest'

import { resetConfiguration } from '@/state/policymaker'

afterEach(() => {
  resetConfiguration()
  // Server-side tests run without a browser environment.
  if (typeof window === 'undefined') return
  window.dataLayer = []
  window.gtag = vi.fn()
  delete window.posthog
  vi.restoreAllMocks()
})
