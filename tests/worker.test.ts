// @vitest-environment node
// The server runs outside a browser; a browser test environment would strip the Origin header.
import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { buildPolicyBundleFiles } from '@/domain/bundle'
import type { PolicyConfiguration } from '@/domain/types'

import { clientNetwork, handle, LIMITS, sealRequest, type Deps } from '../worker/src/index'
import { CONFIRM_SUBJECT, NOTICE_NAME, SUBJECT, ZIP_NAME, type Mail } from '../worker/src/mail'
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
  const deferred: Promise<void>[] = []
  let counter = 0
  const deps: Deps = {
    enabled: true,
    origin: ORIGIN,
    globalDailyCap: 200,
    hashSecret: 'test-secret',
    store,
    send: async (mail) => { sent.push(mail); return true },
    verifyHuman: async (token) => token === 'human',
    defer: (work) => { deferred.push(work) },
    now: () => NOW,
    randomId: () => `id-${String(++counter).padStart(12, '0')}`,
    ...overrides,
  }
  /** Handles a request and then lets the after-response work finish, as the platform would. */
  const run = async (request: Request) => {
    const response = await handle(request, deps)
    await Promise.all(deferred.splice(0))
    return response
  }
  const used = (prefix: string) => [...store.quota].filter(([bucket]) => bucket.startsWith(prefix)).reduce((sum, [, value]) => sum + value.n, 0)
  const confirmPost = (token: string) => new Request(`${ORIGIN}/api/confirm`, {
    method: 'POST',
    headers: { Origin: 'null', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  })
  /** Uses the confirmation link from the given email, as the owner of the address would. */
  const confirm = (mail: Mail) => run(confirmPost(mail.text.match(/\/api\/confirm#([A-Za-z0-9_-]+)/)![1]!))
  /** A whole successful delivery: request, then confirm. Returns the files email. */
  const deliver = async (request: Request) => {
    const before = sent.length
    const response = await run(request)
    if (response.status !== 202 || sent.length === before) return { response, files: undefined }
    await confirm(sent[before]!)
    return { response, files: sent[before + 1] }
  }
  return { deps, store, sent, run, used, confirm, confirmPost, deliver }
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

const withAnswers = (patch: Partial<PolicyConfiguration>) => body({ configuration: { ...configuration, ...patch } })
const stripStamp = (text: string) => text.replace(/id:[a-z0-9-]+/g, 'id:X')

describe('email endpoint: what it sends and stores', () => {
  it('first sends only a confirmation link: no files, nothing typed, nothing saved', async () => {
    const { run, store, sent } = harness()
    expect((await run(post(body()))).status).toBe(202)

    expect(sent).toHaveLength(1)
    const mail = sent[0]!
    expect(mail.to).toBe('person@example.org')
    expect(mail.subject).toBe(CONFIRM_SUBJECT)
    expect(mail.attachment).toBeUndefined()
    // The answers ride in the link, encrypted: none of them is readable in the message.
    for (const typed of ['Example Widgets', 'Example', 'security@example.com', 'example.com/report']) {
      expect(mail.text).not.toContain(typed)
      expect(mail.html).not.toContain(typed)
    }
    expect(mail.text).toContain('Nothing has been saved')
    expect(store.signups).toEqual([])
    expect(store.ghost).toEqual([])
  })

  it('after confirmation emails a ZIP rebuilt from the answers, and stores the address but never the answers', async () => {
    const { deliver, store, sent } = harness()
    const { response, files } = await deliver(post(body()))

    expect(response.status).toBe(202)
    expect(sent).toHaveLength(2)
    const mail = files!
    expect(mail.to).toBe('person@example.org')
    expect(mail.subject).toBe(SUBJECT)
    expect(mail.attachment!.filename).toBe(ZIP_NAME)
    // Nothing the requester typed appears in the message itself.
    for (const typed of ['Example Widgets', 'security@example.com', 'example.com/report']) {
      expect(mail.text).not.toContain(typed)
      expect(mail.html).not.toContain(typed)
    }
    expect(mail.text).toContain('has not verified')

    const zip = unzipSync(Uint8Array.from(atob(mail.attachment!.contentBase64), (char) => char.charCodeAt(0)))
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
    const { deliver, store, sent } = harness()
    await deliver(post(body({ newsletter: false })))
    expect(sent[0]!.text).not.toContain('newsletter')
    expect(sent[1]!.text).not.toContain('newsletter, because')
    expect(store.signups[0]!.newsletter).toBe(false)
    expect(store.ghost).toEqual([])
  })

  it('lets a confirmation link work once', async () => {
    const { run, confirm, sent, store } = harness()
    await run(post(body()))
    expect((await confirm(sent[0]!)).status).toBe(200)
    const second = await confirm(sent[0]!)
    expect(await second.text()).toContain('already been used')
    expect(sent).toHaveLength(2)
    expect(store.signups).toHaveLength(1)
  })

  it('shows a page on GET and sends nothing, which is what mail scanners do', async () => {
    const { run, sent, store } = harness()
    await run(post(body()))
    const response = await run(new Request(`${ORIGIN}/api/confirm`))
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Confirm and send my files')
    expect(sent).toHaveLength(1)
    expect(store.signups).toEqual([])
  })

  it('refuses a link that is forged, altered, expired or from another server', async () => {
    const { run, confirmPost, sent, store, deps } = harness()
    await run(post(body()))
    const token = sent[0]!.text.match(/\/api\/confirm#([A-Za-z0-9_-]+)/)![1]!
    const flipped = token.slice(0, 30) + (token[30] === 'A' ? 'B' : 'A') + token.slice(31)
    const expired = await sealRequest(deps.hashSecret, { email: 'person@example.org', newsletter: true, configuration, expires: NOW.getTime() - 1 })
    const otherServer = await sealRequest('another-secret', { email: 'person@example.org', newsletter: true, configuration, expires: NOW.getTime() + 60_000 })
    for (const bad of ['A'.repeat(80), flipped, expired, otherServer]) {
      expect((await run(confirmPost(bad))).status).toBe(400)
    }
    expect(sent).toHaveLength(1)
    expect(store.signups).toEqual([])
  })

  it('revalidates what a link carries, so an old link cannot bypass a tightened schema', async () => {
    const { run, confirmPost, sent, deps } = harness()
    const unsafe = await sealRequest(deps.hashSecret, {
      email: 'person@example.org', newsletter: false, expires: NOW.getTime() + 60_000,
      configuration: { ...configuration, organizationName: '<img src=x onerror=alert(1)>' },
    })
    expect((await run(confirmPost(unsafe))).status).toBe(400)
    expect(sent).toEqual([])
  })

  it('answers without waiting for the mail provider, so a send and a silent skip look the same', async () => {
    // A provider that never replies must not hold the answer back.
    const { deps } = harness({ send: () => new Promise<boolean>(() => {}) })
    expect((await handle(post(body()), deps)).status).toBe(202)
  })

  it('stores nothing and gives the quota back when the confirmation email cannot be sent', async () => {
    const { run, store, used } = harness({ send: async () => false })
    expect((await run(post(body()))).status).toBe(202)
    expect(store.signups).toEqual([])
    expect(store.ghost).toEqual([])
    expect(used('addr')).toBe(0)
    expect(used('global')).toBe(0)
  })
})

describe('email endpoint: what it refuses', () => {
  it('answers 503 and sends nothing while switched off', async () => {
    const { run, sent } = harness({ enabled: false })
    expect((await run(post(body()))).status).toBe(503)
    expect(sent).toEqual([])
  })

  it.each([
    ['another origin', () => post(body(), { Origin: 'https://evil.example' }), 403],
    ['a non-JSON content type', () => post(body(), { 'Content-Type': 'text/plain' }), 415],
    ['an oversized body', () => post(body({ honeypot: 'x'.repeat(20_000) })), 413],
    ['malformed JSON', () => post('{'), 400],
    ['an unknown key', () => post({ ...body(), cc: 'other@example.org' }), 400],
    ['two recipients', () => post(body({ email: 'a@example.org,b@example.org' })), 400],
    ['a display-name recipient', () => post(body({ email: 'Victim <victim@example.org>' })), 400],
    ['a recipient with a trailing dot', () => post(body({ email: 'person@example.org.' })), 400],
    ['a line break in the organization name', () => post(withAnswers({ organizationName: 'Acme\r\nBcc: x@example.org' })), 400],
    ['a hidden direction-override character', () => post(withAnswers({ organizationName: 'Acme ‮ Ltd' })), 400],
    ['a zero-width character', () => post(withAnswers({ organizationName: 'Acme​Ltd' })), 400],
    ['a line separator character', () => post(withAnswers({ organizationName: 'Acme Ltd' })), 400],
    ['an HTML tag in the organization name', () => post(withAnswers({ organizationName: '<img src=x onerror=alert(1)>' })), 400],
    ['a Markdown link in the organization name', () => post(withAnswers({ organizationName: '[Verify your account](https://evil.example)' })), 400],
    ['a Markdown image in the organization name', () => post(withAnswers({ organizationName: '![](https://evil.example/pixel)' })), 400],
    ['markup inside an email channel', () => post(withAnswers({ channels: [{ type: 'email', prefix: 'mailto:', address: 'x@y.co<svg/onload=alert(1)>' }] })), 400],
    ['markup inside a link channel', () => post(withAnswers({ channels: [{ type: 'url', prefix: 'https://', address: 'a.co/<svg/onload=alert(1)>' }] })), 400],
    ['a quote inside a link channel', () => post(withAnswers({ channels: [{ type: 'url', prefix: 'https://', address: 'a.co/"x;y' }] })), 400],
    ['an HTTP policy address', () => post(withAnswers({ hostUrl: { type: 'url', prefix: 'http://', address: 'example.com/security' } })), 400],
    ['a disclosure window that is not offered', () => post(withAnswers({ cvdTimelineDays: 91 })), 400],
    ['a language that does not exist', () => post(withAnswers({ language: 'xx-XX' as never })), 400],
    ['nine reporting channels', () => post(withAnswers({ channels: Array(9).fill(configuration.channels[0]) })), 400],
    ['an extra key inside the answers', () => post(body({ configuration: { ...configuration, attachment: 'x' } })), 400],
  ])('rejects %s', async (_label, request, status) => {
    const { run, sent, store } = harness()
    expect((await run(request())).status).toBe(status)
    expect(sent).toEqual([])
    expect(store.signups).toEqual([])
  })

  it.each([
    'Example Widgets Ltd', "O'Reilly & Sons (UK), Inc.", 'Société Générale', '株式会社サンプル', 'Yahoo!', 'A+B Co-op 24',
  ])('accepts the ordinary organization name %s', async (organizationName) => {
    const { deliver, sent } = harness()
    expect((await deliver(post(withAnswers({ organizationName })))).response.status).toBe(202)
    expect(sent).toHaveLength(2)
  })

  it('never lets typed text become live markup in the emailed HTML policy', async () => {
    const { deliver } = harness()
    const { files } = await deliver(post(withAnswers({ organizationName: "O'Reilly & Sons (UK), Inc." })))
    const zip = unzipSync(Uint8Array.from(atob(files!.attachment!.contentBase64), (char) => char.charCodeAt(0)))
    const html = strFromU8(zip['disclose-io-vdp.html']!)
    expect(html).toContain('Reilly &amp; Sons (UK), Inc.')
    expect(html).not.toMatch(/<(script|img|svg|iframe|object|embed|form)\b/i)
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
  })

  it('refuses when the abuse check fails', async () => {
    const { run, sent } = harness()
    expect((await run(post(body({ turnstileToken: 'bot' })))).status).toBe(403)
    expect(sent).toEqual([])
  })

  it('answers a filled honeypot like a success and does nothing', async () => {
    const { run, sent, store } = harness()
    expect((await run(post(body({ honeypot: 'https://spam.example' })))).status).toBe(202)
    expect(sent).toEqual([])
    expect(store.signups).toEqual([])
  })

  it('answers unknown API paths itself and never passes them on', async () => {
    const { run } = harness()
    expect((await run(new Request(`${ORIGIN}/api/anything`))).status).toBe(404)
    expect((await run(new Request(`${ORIGIN}/api/email-artifacts`))).status).toBe(405)
  })
})

describe('email endpoint: limits', () => {
  it('mails one address at most twice a day, answering the same way after that', async () => {
    const { run, sent, used } = harness()
    for (let attempt = 0; attempt < 4; attempt++) {
      // Gmail ignores dots and +tags, so these are all one mailbox.
      const email = ['jo.smith@gmail.com', 'josmith+a@gmail.com', 'j.o.smith@googlemail.com', 'josmith@gmail.com'][attempt]!
      expect((await run(post(body({ email }), {}, `203.0.113.${attempt + 1}`))).status).toBe(202)
    }
    expect(sent).toHaveLength(LIMITS.perAddressDay)
    expect(normalizeForLimits('Jo.Smith+x@GoogleMail.com')).toBe('josmith@gmail.com')
    // Requests that sent nothing did not use up the shared daily allowance.
    expect(used('global')).toBe(LIMITS.perAddressDay)
  })

  it('limits one network per day', async () => {
    const { run, sent } = harness()
    const statuses: number[] = []
    for (let attempt = 0; attempt < LIMITS.perIpDay + 1; attempt++) {
      statuses.push((await run(post(body({ email: `user${attempt}@example.org` })))).status)
    }
    expect(statuses).toEqual([...Array(LIMITS.perIpDay).fill(202), 429])
    expect(sent).toHaveLength(LIMITS.perIpDay)
  })

  it('treats one IPv6 /48 as one network', () => {
    const network = (ip: string) => clientNetwork(new Request(ORIGIN, { headers: { 'CF-Connecting-IP': ip } }))
    expect(network('2001:db8:1:2::1')).toBe(network('2001:db8:1:ffff:aaaa::9'))
    expect(network('2001:db8:1::1')).not.toBe(network('2001:db8:2::1'))
    expect(network('203.0.113.7')).toBe('203.0.113.7')
  })

  it('stops for everyone at the global daily cap, with one answer for every address', async () => {
    const { run, sent, store, deps } = harness({ globalDailyCap: 2 })
    const statuses: number[] = []
    for (let attempt = 0; attempt < 3; attempt++) {
      statuses.push((await run(post(body({ email: `cap${attempt}@example.org` }), {}, `198.51.100.${attempt + 1}`))).status)
    }
    expect(statuses).toEqual([202, 202, 503])
    expect(sent).toHaveLength(2)
    // An address that is already over its own limit gets the same 503, not a telltale 202.
    expect((await run(post(body({ email: 'cap0@example.org' }), {}, '198.51.100.50'))).status).toBe(503)
    expect(deps.globalDailyCap).toBe(2)
    expect(store.signups).toEqual([])
  })
})

describe('delete link', () => {
  async function signupAndToken(extraSignups: Array<Record<string, unknown>> = []) {
    const context = harness()
    const first = await context.deliver(post(body()))
    for (const [index, extra] of extraSignups.entries()) await context.deliver(post(body(extra), {}, `198.51.100.${index + 1}`))
    const token = first.files!.text.match(/\/api\/forget#([a-z0-9-]+)/)![1]!
    return { ...context, token }
  }

  // A real browser sends "Origin: null" here, because the delete page is served with
  // "Referrer-Policy: no-referrer". The delete code is the authorization.
  const forgetPost = (token: string, mode: string) =>
    new Request(`${ORIGIN}/api/forget`, {
      method: 'POST',
      headers: { Origin: 'null', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, mode }),
    })

  it('changes nothing on a GET, which is what mail scanners send', async () => {
    const { run, store } = await signupAndToken()
    const response = await run(new Request(`${ORIGIN}/api/forget`))
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('Delete my record')
    expect(store.signups).toHaveLength(1)
  })

  it('deletes every record for the address and cancels a newsletter add that has not been applied', async () => {
    const { run, store, token } = await signupAndToken([{ newsletter: false }])
    expect(store.signups).toHaveLength(2)
    expect((await run(forgetPost(token, 'delete'))).status).toBe(200)
    expect(store.signups).toEqual([])
    expect(store.ghost.map((entry) => entry.action)).toEqual(['remove'])
    expect(store.suppressed.size).toBe(0)
  })

  it('can also block all future mail to the address, without keeping the address', async () => {
    const { run, store, sent, token } = await signupAndToken()
    await run(forgetPost(token, 'suppress'))
    expect(store.suppressed.size).toBe(1)
    expect([...store.suppressed].join()).not.toContain('person')
    const mailsBefore = sent.length
    expect((await run(post(body(), {}, '198.51.100.9'))).status).toBe(202)
    expect(sent).toHaveLength(mailsBefore)
  })

  it('lets the owner of an address block all mail from the confirmation email, before anything is saved', async () => {
    const { run, sent, store } = harness()
    await run(post(body()))
    const block = sent[0]!.text.match(/\/api\/forget#(block-[0-9a-f-]+)/)![1]!
    await run(forgetPost(block, 'suppress'))
    expect(store.suppressed.size).toBe(1)
    // The pending confirmation link is dead too, and a new request sends nothing.
    expect((await run(new Request(`${ORIGIN}/api/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: sent[0]!.text.match(/\/api\/confirm#([A-Za-z0-9_-]+)/)![1]! }) }))).status).toBe(400)
    await run(post(body(), {}, '198.51.100.9'))
    expect(sent).toHaveLength(1)
    expect(store.signups).toEqual([])
  })

  it('ignores a block link with a forged signature', async () => {
    const { run, store } = harness()
    await run(forgetPost(`block-${'a'.repeat(64)}-${'b'.repeat(64)}`, 'suppress'))
    expect(store.suppressed.size).toBe(0)
  })

  it('gives the same answer for a wrong code and deletes nothing', async () => {
    const { run, store } = await signupAndToken()
    expect((await run(forgetPost('not-a-real-code-000000', 'delete'))).status).toBe(200)
    expect(store.signups).toHaveLength(1)
  })
})
