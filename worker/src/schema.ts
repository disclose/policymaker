import { channelUri, normalizeChannelInput } from '@/domain/channels'
import { normalizeDomainInput } from '@/domain/dns'
import { isValidReportingLanguages, normalizeReportingLanguages } from '@/domain/languages'
import { policySource } from '@/generated/policies'
import type { Channel, PolicyConfiguration } from '@/domain/types'

/**
 * Server-side request schema. The wizard's validators are written for helpful form feedback; this
 * file is the security boundary, so it works by allowlist. Every typed value must consist only of
 * characters that cannot become markup: the generated HTML policy is rendered from Markdown with
 * raw HTML enabled, so "<", ">", brackets, quotes and backticks in an organization name or a
 * channel would otherwise become live content in a file that disclose.io emails to someone.
 *
 * It returns a freshly built object and never passes any client object through.
 */
export const MAX_BODY_BYTES = 16 * 1024
export const CVD_DAYS = [180, 120, 90, 60, 45, 30, 0]
const MAX_CHANNELS = 8
const MAX_NAME = 120
const MAX_URI = 400

// Letters, marks and digits in any script, plus a short list of plain punctuation. Invisible and
// direction-changing characters are not letters, marks or digits, so they are excluded too.
const ORGANIZATION_NAME = /^[\p{L}\p{M}\p{N} .,&'()!+-]+$/u
// ASCII addresses only. An internationalized domain must be given in its punycode form.
const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/
// HTTPS only, and only characters that are inert in HTML, Markdown and a quoted DNS TXT value.
const HTTPS_URL = /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?::\d{1,5})?(?:\/[A-Za-z0-9._~%&+=:@\/?#-]*)?$/
const LANGUAGE_TAGS = /^[A-Za-z0-9, -]*$/

export type EmailRequest = {
  email: string
  newsletter: boolean
  turnstileToken: string
  honeypot: string
  configuration: PolicyConfiguration
}

export type ParseResult = { ok: true; value: EmailRequest } | { ok: false; field: string }

const fail = (field: string): ParseResult => ({ ok: false, field })

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value)
  return present.length === keys.length && keys.every((key) => present.includes(key))
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length <= max ? trimmed : null
}

export function isDeliverableEmail(value: string): boolean {
  return value.length <= 254 && EMAIL.test(value)
}

function parseChannel(value: unknown, host: boolean): Channel | null {
  if (!isRecord(value) || !exactKeys(value, ['type', 'prefix', 'address'])) return null
  const prefix = text(value.prefix, 16)
  const address = text(value.address, MAX_URI)
  if (prefix === null || !address) return null
  // Rebuild from the typed text alone, so type and prefix are whatever the wizard itself derives.
  const channel = normalizeChannelInput(`${prefix}${address}`)
  if (channel.type !== value.type || channel.prefix !== prefix) return null
  if (channel.type === 'email') {
    return !host && channel.prefix === 'mailto:' && isDeliverableEmail(channel.address) ? channel : null
  }
  if (channel.type !== 'url' || channel.prefix !== 'https://') return null
  const uri = channelUri(channel)
  return uri.length <= MAX_URI && HTTPS_URL.test(uri) ? channel : null
}

export function parseEmailRequest(input: unknown): ParseResult {
  if (!isRecord(input)) return fail('body')
  if (!exactKeys(input, ['email', 'newsletter', 'turnstileToken', 'honeypot', 'configuration'])) return fail('body')

  const email = text(input.email, 254)
  if (!email || !isDeliverableEmail(email)) return fail('email')
  if (typeof input.newsletter !== 'boolean') return fail('newsletter')
  const turnstileToken = text(input.turnstileToken, 2048)
  if (turnstileToken === null || !/^[A-Za-z0-9._-]*$/.test(turnstileToken)) return fail('turnstileToken')
  if (typeof input.honeypot !== 'string') return fail('honeypot')
  const honeypot = input.honeypot.slice(0, 200)

  const raw = input.configuration
  if (!isRecord(raw)) return fail('configuration')
  if (!exactKeys(raw, [
    'language', 'organizationName', 'organizationDomain', 'reportingLanguages', 'channels', 'cvdTimelineDays', 'hostUrl',
  ])) return fail('configuration')

  const locales = policySource.locales as readonly string[]
  if (typeof raw.language !== 'string' || !locales.includes(raw.language)) return fail('language')

  const organizationName = text(raw.organizationName, MAX_NAME)
  if (!organizationName || !ORGANIZATION_NAME.test(organizationName)) return fail('organizationName')

  const domainText = text(raw.organizationDomain, 253)
  if (domainText === null) return fail('organizationDomain')
  const organizationDomain = domainText ? normalizeDomainInput(domainText) : ''
  if (domainText && !organizationDomain) return fail('organizationDomain')

  const languagesText = text(raw.reportingLanguages, 120)
  if (languagesText === null || !LANGUAGE_TAGS.test(languagesText) || !isValidReportingLanguages(languagesText)) {
    return fail('reportingLanguages')
  }
  const reportingLanguages = languagesText ? normalizeReportingLanguages(languagesText) : ''

  if (!Array.isArray(raw.channels) || raw.channels.length < 1 || raw.channels.length > MAX_CHANNELS) {
    return fail('channels')
  }
  const channels: Channel[] = []
  for (const entry of raw.channels) {
    const channel = parseChannel(entry, false)
    if (!channel) return fail('channels')
    channels.push(channel)
  }

  if (typeof raw.cvdTimelineDays !== 'number' || !CVD_DAYS.includes(raw.cvdTimelineDays)) return fail('cvdTimelineDays')

  const hostUrl = parseChannel(raw.hostUrl, true)
  if (!hostUrl) return fail('hostUrl')

  return {
    ok: true,
    value: {
      email,
      newsletter: input.newsletter,
      turnstileToken,
      honeypot,
      configuration: {
        language: raw.language as PolicyConfiguration['language'],
        organizationName,
        organizationDomain,
        reportingLanguages,
        channels,
        cvdTimelineDays: raw.cvdTimelineDays,
        hostUrl,
      },
    },
  }
}

/**
 * Key used only for rate limits and the do-not-email list. Delivery always goes to the address as
 * typed. Gmail ignores dots and "+tag", so those collapse to one key.
 */
export function normalizeForLimits(email: string): string {
  const [local = '', domain = ''] = email.trim().toLowerCase().split('@')
  if (domain === 'gmail.com' || domain === 'googlemail.com') {
    return `${local.split('+')[0]!.replaceAll('.', '')}@gmail.com`
  }
  return `${local.split('+')[0]}@${domain}`
}
