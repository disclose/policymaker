import type { PolicyConfiguration } from './types'

/**
 * The one place in the app that talks to a server, and only when a visitor presses "Send" in the
 * optional "Email me these files" box. Everything else stays in the browser.
 *
 * The feature is off unless a build sets both values below, so a fork never inherits the hosted
 * service. The endpoint must be a same-origin /api/ path.
 */
export type EmailDeliveryConfig = { endpoint: string; turnstileSiteKey: string }

export function emailDeliveryConfig(): EmailDeliveryConfig | null {
  const endpoint = String(import.meta.env.VITE_EMAIL_API ?? '').trim()
  const turnstileSiteKey = String(import.meta.env.VITE_TURNSTILE_SITE_KEY ?? '').trim()
  if (!/^\/api\/[a-z-]+$/.test(endpoint) || !turnstileSiteKey) return null
  return { endpoint, turnstileSiteKey }
}

export type EmailOutcome = 'accepted' | 'invalid' | 'rate_limited' | 'check_failed' | 'unavailable' | 'failed'

export type EmailDeliveryRequest = {
  email: string
  newsletter: boolean
  turnstileToken: string
  honeypot: string
  configuration: PolicyConfiguration
}

const OUTCOME_BY_STATUS: Record<number, EmailOutcome> = {
  202: 'accepted',
  400: 'invalid',
  403: 'check_failed',
  429: 'rate_limited',
  503: 'unavailable',
}

export async function requestEmailDelivery(
  config: EmailDeliveryConfig,
  request: EmailDeliveryRequest,
): Promise<EmailOutcome> {
  // Plain copies, so nothing reactive or unexpected rides along with the answers.
  const body = {
    email: request.email.trim(),
    newsletter: request.newsletter,
    turnstileToken: request.turnstileToken,
    honeypot: request.honeypot,
    configuration: {
      language: request.configuration.language,
      organizationName: request.configuration.organizationName,
      organizationDomain: request.configuration.organizationDomain,
      reportingLanguages: request.configuration.reportingLanguages,
      channels: request.configuration.channels.map(({ type, prefix, address }) => ({ type, prefix, address })),
      cvdTimelineDays: request.configuration.cvdTimelineDays,
      hostUrl: {
        type: request.configuration.hostUrl.type,
        prefix: request.configuration.hostUrl.prefix,
        address: request.configuration.hostUrl.address,
      },
    },
  }
  try {
    const response = await fetch(config.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    })
    return OUTCOME_BY_STATUS[response.status] ?? 'failed'
  } catch {
    return 'failed'
  }
}
