// @vitest-environment node
// The server runs outside a browser; a browser test environment would strip the Origin header.
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { buildPolicyBundleFiles } from '@/domain/bundle'
import type { PolicyConfiguration } from '@/domain/types'

import { handle, LIMITS, type Deps } from '../worker/src/index'
import { NOTICE_NAME, SUBJECT, ZIP_NAME, type Mail } from '../worker/src/mail'
import { normalizeForLimits } from '../worker/src/schema'
import { MemoryStore } from '../worker/src/store'

const ORIGIN = 'https://policymaker.example'
const NOW = new Date('2026-12-01T12:00:00Z')

const configuration: PolicyConfiguration = {
  language: 'en-US',
  organizationName: 'Example Widgets Ltd',
  organizationDomain: '',
  reportingLanguages: 'en, fr-FR',
  channels: [
    { type: 'email', prefix: 'mailto:', address: 'security@example.com' },
    { type: 'url', prefix: 'https://', address: 'example.com/report' },
  ],
  cvdTimelineDays: 90,
  hostUrl: { type: 'url', prefix: 'https://', address: 'example.com/security' },
}

function harness(overrides: Partial<Deps> = {}) {
  const store = new MemoryStore()
  const sent: Mail[] = []
  let counter = 0
  const deps: Deps = {
    enabled: true,
    origin: ORIGIN,
    globalDailyCap: 200,
    hashSecret: 'test-secret',
    store,
    send: async (mail) => { sent.push(mail); return true },
    verifyHuman: async (token) => token === 'human',
    now: () => NOW,
    randomId: () => `id-${String(++counter).padStart(12, '0')}`,
    ...overrides,
  }
  return { deps, store, sent }
}

function body(extra: Record<string, unknown> = {}) {
  return { email: 'person@example.org', newsletter: true, turnstileToken: 'human', honeypot: '', configuration, ...extra }
}

function post(payload: unknown, headers: Record<string, string> = {}, ip = '203.0.113.7') {
  return new Request(`${ORIGIN}/api/email-artifacts`, {
    method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

const stripStamp = (text: string) => text.replace(/id:[a-z0-9-]+/g, 'id:X')

describe('email endpoint: what it sends and stores', () => {
  it('emails a ZIP rebuilt from the answers, and stores the address but never the answers', async () => {
    const { deps, store, sent } = harness()
    const response = await handle(post(body()), deps)

    expect(response.status).toBe(202)
    expect(sent).toHaveLength(1)
    const mail = sent[0]!
    expect(mail.to).toBe('person@example.org')
    expect(mail.subject).toBe(SUBJECT)
    expect(mail.attachment.filename).toBe(ZIP_NAME)
    // Nothing the requester typed appears in the message itself.
    for (const typed of ['Example Widgets', 'security@example.com', 'example.com/report']) {
      expect(mail.text).not.toContain(typed)
      expect(mail.html).not.toContain(typed)
    }
    expect(mail.text).toContain('has not verified')

    const zip = unzipSync(Uint8Array.from(atob(mail.attachment.contentBase64), (char) => char.charCodeAt(0)))
    const expected = buildPolicyBundleFiles(configuration, NOW)
    expect(Object.keys(zip).sort()).toEqual([NOTICE_NAME, ...Object.keys(expected)].sort())
    for (const [name, content] of Object.entries(expected)) {
      expect(stripStamp(strFromU8(zip[name]!)), name).toBe(stripStamp(content))
    }

    expect(store.signups).toHaveLength(1)
    expect(store.signups[0]).toMatchObject({ email: 'person@example.org', newsletter: true })
    expect(JSON.stringify([store.signups, store.ghost, [...store.quota.keys()]])).not.toContain('Example Widgets')
    expect(store.ghost).toEqual([expect.objectContaining({ email: 'person@example.org', action: 'add' })])
  })

  it('does not queue a newsletter add when the box is unticked', async () => {
    const { deps, store, sent } = harness()
    expect((await handle(post(body({ newsletter: false })), deps)).status).toBe(202)
    expect(sent[0]!.text).not.toContain('newsletter, because')
    expect(store.signups[0]!.newsletter).toBe(false)
    expect(store.ghost).toEqual([])
  })

  it('stores nothing when the send fails', async () => {
    const { deps, store } = harness({ send: async () => false })
    expect((await handle(post(body()), deps)).status).toBe(502)
    expect(store.signups).toEqual([])
    expect(store.ghost).toEqual([])
  })
})

describe('email endpoint: what it refuses', () => {
  it('answers 503 and sends nothing while switched off', async () => {
    const { deps, sent } = harness({ enabled: false })
    expect((await handle(post(body()), deps)).status).toBe(503)
    expect(sent).toEqual([])
  })

  it.each([
    ['another origin', () => post(body(), { Origin: 'https://evil.example' }), 403],
    ['a non-JSON content type', () => post(body(), { 'Content-Type': 'text/plain' }), 415],
    ['an oversized body', () => post(body({ honeypot: 'x'.repeat(20_000) })), 413],
    ['malformed JSON', () => post('{'), 400],
    ['an unknown key', () => post({ ...body(), cc: 'other@example.org' }), 400],
    ['two recipients', () => post(body({ email: 'a@example.org,b@example.org' })), 400],
    ['a line break in the organization name', () => post(body({ configuration: { ...configuration, organizationName: 'Acme\r\nBcc: x@example.org' } })), 400],
    ['a hidden direction-override character', () => post(body({ configuration: { ...configuration, organizationName: 'Acme ‮ Ltd' } })), 400],
    ['an HTTP policy address', () => post(body({ configuration: { ...configuration, hostUrl: { type: 'url', prefix: 'http://', address: 'example.com/security' } } })), 400],
    ['a disclosure window that is not offered', () => post(body({ configuration: { ...configuration, cvdTimelineDays: 91 } })), 400],
    ['a language that does not exist', () => post(body({ configuration: { ...configuration, language: 'xx-XX' } })), 400],
    ['nine reporting channels', () => post(body({ configuration: { ...configuration, channels: Array(9).fill(configuration.channels[0]) } })), 400],
    ['an extra key inside the answers', () => post(body({ configuration: { ...configuration, attachment: 'x' } })), 400],
  ])('rejects %s', async (_label, request, status) => {
    const { deps, sent, store } = harness()
    expect((await handle(request(), deps)).status).toBe(status)
    expect(sent).toEqual([])
    expect(store.signups).toEqual([])
  })

  it('refuses when the abuse check fails', async () => {
    const { deps, sent } = harness()
    expect((await handle(post(body({ turnstileToken: 'bot' })), deps)).status).toBe(403)
    expect(sent).toEqual([])
  })

  it('answers a filled honeypot like a success and does nothing', async () => {
    const { deps, sent, store } = harness()
    expect((await handle(post(body({ honeypot: 'https://spam.example' })), deps)).status).toBe(202)
    expect(sent).toEqual([])
    expect(store.signups).toEqual([])
  })

  it('answers unknown API paths itself and never passes them on', async () => {
    const { deps } = harness()
    expect((await handle(new Request(`${ORIGIN}/api/anything`), deps)).status).toBe(404)
    expect((await handle(new Request(`${ORIGIN}/api/email-artifacts`), deps)).status).toBe(405)
  })
})

describe('email endpoint: limits', () => {
  it('mails one address at most twice a day, answering the same way after that', async () => {
    const { deps, sent } = harness()
    for (let attempt = 0; attempt < 4; attempt++) {
      // Gmail ignores dots and +tags, so these are all one mailbox.
      const email = ['jo.smith@gmail.com', 'josmith+a@gmail.com', 'j.o.smith@googlemail.com', 'josmith@gmail.com'][attempt]!
      expect((await handle(post(body({ email }), {}, `203.0.113.${attempt + 1}`), deps)).status).toBe(202)
    }
    expect(sent).toHaveLength(LIMITS.perAddressDay)
    expect(normalizeForLimits('Jo.Smith+x@GoogleMail.com')).toBe('josmith@gmail.com')
  })

  it('limits one network per day', async () => {
    const { deps, sent } = harness()
    const statuses: number[] = []
    for (let attempt = 0; attempt < LIMITS.perIpDay + 1; attempt++) {
      statuses.push((await handle(post(body({ email: `user${attempt}@example.org` })), deps)).status)
    }
    expect(statuses).toEqual([...Array(LIMITS.perIpDay).fill(202), 429])
    expect(sent).toHaveLength(LIMITS.perIpDay)
  })

  it('treats one IPv6 /64 as one network', async () => {
    const { deps } = harness()
    const statuses: number[] = []
    for (let attempt = 0; attempt < LIMITS.perIpDay + 1; attempt++) {
      statuses.push((await handle(post(body({ email: `v6-${attempt}@example.org` }), {}, `2001:db8:1:2::${attempt + 1}`), deps)).status)
    }
    expect(statuses.at(-1)).toBe(429)
  })

  it('stops for everyone at the global daily cap', async () => {
    const { deps, sent } = harness({ globalDailyCap: 2 })
    const statuses: number[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      statuses.push((await handle(post(body({ email: `cap${attempt}@example.org` }), {}, `198.51.100.${attempt + 1}`), deps)).status)
    }
    expect(statuses).toEqual([202, 202, 503])
    expect(sent).toHaveLength(2)
  })
})

describe('delete link', () => {
  async function signupAndToken() {
    const context = harness()
    await handle(post(body()), context.deps)
    const token = context.sent[0]!.text.match(/\/api\/forget#([a-z0-9-]+)/)![1]!
    return { ...context, token }
  }

  const forgetPost = (token: string, mode: string, origin = ORIGIN) =>
    new Request(`${ORIGIN}/api/forget`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, mode }),
    })

  it('changes nothing on a GET, which is what mail scanners send', async () => {
    const { deps, store } = await signupAndToken()
    const response = await handle(new Request(`${ORIGIN}/api/forget`), deps)
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Delete my record')
    expect(store.signups).toHaveLength(1)
  })

  it('deletes the record and queues the newsletter removal', async () => {
    const { deps, store, token } = await signupAndToken()
    expect((await handle(forgetPost(token, 'delete'), deps)).status).toBe(200)
    expect(store.signups).toEqual([])
    expect(store.ghost.map((entry) => entry.action)).toEqual(['add', 'remove'])
    expect(store.suppressed.size).toBe(0)
  })

  it('can also block all future mail to the address, without keeping the address', async () => {
    const { deps, store, sent, token } = await signupAndToken()
    await handle(forgetPost(token, 'suppress'), deps)
    expect(store.suppressed.size).toBe(1)
    expect([...store.suppressed].join()).not.toContain('person')
    expect((await handle(post(body(), {}, '198.51.100.9'), deps)).status).toBe(202)
    expect(sent).toHaveLength(1)
  })

  it('gives the same answer for a wrong code and deletes nothing', async () => {
    const { deps, store } = await signupAndToken()
    expect((await handle(forgetPost('not-a-real-code-000000', 'delete'), deps)).status).toBe(200)
    expect(store.signups).toHaveLength(1)
  })
})
