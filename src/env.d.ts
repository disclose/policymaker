/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Same-origin path of the email endpoint, for example /api/email-artifacts. Unset turns the feature off. */
  readonly VITE_EMAIL_API?: string
  readonly VITE_TURNSTILE_SITE_KEY?: string
}

declare module '*.md?raw' {
  const content: string
  export default content
}

declare global {
  interface Window {
    dataLayer: unknown[]
    gtag?: (...args: unknown[]) => void
    posthog?: {
      __loaded?: boolean
      capture: (event: string, properties?: Record<string, unknown>) => void
    }
  }
}

export {}
