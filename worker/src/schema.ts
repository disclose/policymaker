import { isEmailAddress, isValidDisclosureChannel, isValidHostChannel, normalizeChannelInput } from '@/domain/channels'
import { normalizeDomainInput } from '@/domain/dns'
import { isValidReportingLanguages, normalizeReportingLanguages } from '@/domain/languages'
import { policySource } from '@/generated/policies'
import type { Channel, PolicyConfiguration } from '@/domain/types'

/**
 * Server-side request schema. The wizard's validators are written for helpful form feedback; this
 * file is the security boundary, so it is stricter: exact keys, allowlisted values, length caps and
 * no control or bidirectional characters. It returns a freshly built object and never passes any
 * client object through.
 */
export const MAX_BODY_BYTES = 16 * 1024
export const CVD_DAYS = [180, 120, 90, 60, 45, 30, 0]
const MAX_CHANNELS = 8
const MAX_EMAIL = 254
const MAX_NAME = 120
const MAX_URI = 400

// C0/C1 controls (including CR and LF), zero-width and bidirectional formatting characters.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠-⁩﻿]/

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

function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text.length <= max && !UNSAFE.test(text) ? text : null
}

function parseChannel(value: unknown, host: boolean): Channel | null {
  if (!isRecord(value) || !exactKeys(value, ['type', 'prefix', 'address'])) return null
  const prefix = cleanText(value.prefix, 16)
  const address = cleanText(value.address, MAX_URI)
  if (prefix === null || address === null || !address) return null
  // Rebuild from the typed text alone, so type and prefix are whatever the wizard itself derives.
  const channel = normalizeChannelInput(`${prefix}${address}`)
  if (channel.type !== value.type || channel.prefix !== prefix) return null
  return (host ? isValidHostChannel(channel) : isValidDisclosureChannel(channel)) ? channel : null
}

export function parseEmailRequest(input: unknown): ParseResult {
  if (!isRecord(input)) return fail('body')
  if (!exactKeys(input, ['email', 'newsletter', 'turnstileToken', 'honeypot', 'configuration'])) return fail('body')

  const email = cleanText(input.email, MAX_EMAIL)
  if (!email || /[\s,;<>"]/.test(email) || !isEmailAddress(email) || email.toLowerCase().startsWith('mailto:')) {
    return fail('email')
  }
  if (typeof input.newsletter !== 'boolean') return fail('newsletter')
  const turnstileToken = cleanText(input.turnstileToken, 2048)
  if (turnstileToken === null) return fail('turnstileToken')
  const honeypot = typeof input.honeypot === 'string' ? input.honeypot.slice(0, 200) : null
  if (honeypot === null) return fail('honeypot')

  const raw = input.configuration
  if (!isRecord(raw)) return fail('configuration')
  if (!exactKeys(raw, [
    'language', 'organizationName', 'organizationDomain', 'reportingLanguages', 'channels', 'cvdTimelineDays', 'hostUrl',
  ])) return fail('configuration')

  const locales = policySource.locales as readonly string[]
  if (typeof raw.language !== 'string' || !locales.includes(raw.language)) return fail('language')

  const organizationName = cleanText(raw.organizationName, MAX_NAME)
  if (!organizationName) return fail('organizationName')

  const domainText = cleanText(raw.organizationDomain, 253)
  if (domainText === null) return fail('organizationDomain')
  const organizationDomain = domainText ? normalizeDomainInput(domainText) : ''
  if (domainText && !organizationDomain) return fail('organizationDomain')

  const languagesText = cleanText(raw.reportingLanguages, 120)
  if (languagesText === null || !isValidReportingLanguages(languagesText)) return fail('reportingLanguages')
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
