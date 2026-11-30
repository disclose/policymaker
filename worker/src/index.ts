import { strFromU8, strToU8, unzlibSync, zipSync, zlibSync } from 'fflate'

import { buildPolicyBundleFiles } from '@/domain/bundle'
import type { PolicyConfiguration } from '@/domain/types'

import { composeConfirmMail, composeMail, NOTICE, NOTICE_NAME, resendSender, type SendMail } from './mail'
import { MAX_BODY_BYTES, normalizeForLimits, parseEmailRequest } from './schema'
import { D1Store, type D1Like, type Store } from './store'

/**
 * Backend for Policymaker's optional "Email me these files" box. It is the only server-side code
 * in the project and runs only when a visitor uses that box.
 *
 * Delivery is confirm-first. A request sends one fixed-text email with a confirmation link to the
 * typed address. The answers ride inside that link, encrypted, so nothing is stored while the
 * request is unconfirmed. Only when the owner of the address uses the link are the files rebuilt
 * (with the same generator the browser uses, so no caller-supplied attachment is ever sent),
 * emailed, and the address recorded. The answers themselves are never stored.
 */
export const CONSENT_VERSION = '2026-11-30'
export const LIMITS = { perIpDay: 5, perAddressDay: 2, perAddress30Days: 3, globalDayDefault: 200 }
const RETENTION_DAYS = 365
const CONFIRM_HOURS = 24
const MAX_LINK_TOKEN = 6000
const DAY_MS = 86_400_000

export type Env = {
  DB: D1Like
  /** Kill switch. Anything other than "on" makes the endpoint answer 503. */
  EMAIL_ENABLED?: string
  RESEND_API_KEY?: string
  MAIL_FROM?: string
  MAIL_REPLY_TO?: string
  TURNSTILE_SECRET?: string
  /** Secret for keyed hashes of addresses and IPs. */
  HASH_SECRET?: string
  /** Exact origin allowed to call the API, for example https://policymaker.disclose.io */
  ALLOWED_ORIGIN?: string
  GLOBAL_DAILY_CAP?: string
}

export type Deps = {
  enabled: boolean
  origin: string
  globalDailyCap: number
  hashSecret: string
  store: Store
  send: SendMail
  verifyHuman: (token: string) => Promise<boolean>
  /** Runs work after the response has been sent (ctx.waitUntil in production). */
  defer: (work: Promise<void>) => void
  now: () => Date
  randomId: () => string
}

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
}

function json(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8' },
  })
}

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Policymaker</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1.25rem;color:#1a1a2e;background:#f5f5f7}h1{font-size:1.4rem}button{font:inherit;padding:.6rem 1rem;margin:.25rem .5rem .25rem 0;border:1px solid #6340e8;border-radius:8px;background:#6340e8;color:#fff;cursor:pointer}button.quiet{background:#fff;color:#6340e8}input[type=text]{font:inherit;width:100%;padding:.5rem;border:1px solid #c0c0cc;border-radius:8px}</style></head><body><h1>${title}</h1>${body}<p><a href="/">Back to Policymaker</a></p></body></html>`
  return new Response(html, { status, headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8' } })
}

async function hmacHex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value))
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function base64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

type SealedRequest = { email: string; newsletter: boolean; configuration: PolicyConfiguration; expires: number }

async function linkKey(secret: string): Promise<CryptoKey> {
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`confirm-link:${secret}`))
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/** Compresses and encrypts a request (AES-256-GCM) so it can travel in the confirmation link. */
export async function sealRequest(secret: string, request: SealedRequest): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plain = Uint8Array.from(zlibSync(strToU8(JSON.stringify(request)), { level: 9 }))
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await linkKey(secret), plain))
  const token = new Uint8Array(iv.length + cipher.length)
  token.set(iv)
  token.set(cipher, iv.length)
  return base64Url(token)
}

/** Null for anything that is not a link this server issued. */
export async function openRequest(secret: string, token: string): Promise<SealedRequest | null> {
  try {
    const bytes = fromBase64Url(token)
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await linkKey(secret), bytes.slice(12))
    return JSON.parse(strFromU8(unzlibSync(new Uint8Array(plain)))) as SealedRequest
  } catch {
    return null
  }
}

/** A link that lets the owner of an address block all Policymaker mail to it, before anything is saved. */
async function blockToken(secret: string, emailKey: string): Promise<string> {
  return `block-${emailKey}-${await hmacHex(secret, `block:${emailKey}`)}`
}

/** IPv6 addresses are grouped by /48: a single host or customer is commonly given that much. */
export function clientNetwork(request: Request): string {
  const ip = (request.headers.get('CF-Connecting-IP') ?? '').trim().toLowerCase()
  if (!ip) return 'unknown'
  if (!ip.includes(':')) return ip
  const [head = '', tail = ''] = ip.split('::')
  const groups = head.split(':').filter(Boolean)
  const missing = 8 - groups.length - tail.split(':').filter(Boolean).length
  const full = [...groups, ...Array(Math.max(missing, 0)).fill('0'), ...tail.split(':').filter(Boolean)]
  return full.slice(0, 3).join(':') + '::/48'
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

/** Reads at most `limit` bytes; null when the body is larger. */
async function readLimited(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get('Content-Length') ?? '0')
  if (declared > limit || !request.body) return declared > limit ? null : new Uint8Array()
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel()
      return null
    }
    chunks.push(value)
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

const ACCEPTED = () => json(202, { ok: true })

async function emailArtifacts(request: Request, deps: Deps): Promise<Response> {
  if (!deps.enabled) return json(503, { error: 'unavailable' })
  if (request.headers.get('Origin') !== deps.origin) return json(403, { error: 'origin' })
  if (!(request.headers.get('Content-Type') ?? '').toLowerCase().startsWith('application/json')) {
    return json(415, { error: 'content_type' })
  }

  const bytes = await readLimited(request, MAX_BODY_BYTES)
  if (bytes === null) return json(413, { error: 'too_large' })
  let input: unknown
  try {
    input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    return json(400, { error: 'invalid', field: 'body' })
  }
  const parsed = parseEmailRequest(input)
  if (!parsed.ok) return json(400, { error: 'invalid', field: parsed.field })
  const { email, newsletter, configuration, turnstileToken, honeypot } = parsed.value

  // A filled honeypot gets the same answer as a real success and nothing else happens.
  if (honeypot) return ACCEPTED()
  if (!(await deps.verifyHuman(turnstileToken))) return json(403, { error: 'check_failed' })

  const now = deps.now()
  const day = now.toISOString().slice(0, 10)
  const window30 = Math.floor(now.getTime() / (30 * DAY_MS))
  const dayEnd = new Date(now.getTime() + 2 * DAY_MS).toISOString()
  const emailKey = await hmacHex(deps.hashSecret, `email:${normalizeForLimits(email)}`)
  const networkKey = await hmacHex(deps.hashSecret, `net:${day}:${clientNetwork(request)}`)

  const ipBucket = `ip:${networkKey}`
  const globalBucket = `global:${day}`
  const dayBucket = `addr:${emailKey}:${day}`
  const monthBucket = `addr30:${emailKey}:${window30}`
  const windowEnd = new Date((window30 + 2) * 30 * DAY_MS).toISOString()

  const linkToken = await sealRequest(deps.hashSecret, { email, newsletter, configuration, expires: now.getTime() + CONFIRM_HOURS * 3_600_000 })
  if (linkToken.length > MAX_LINK_TOKEN) return json(400, { error: 'invalid', field: 'configuration' })

  if (!(await deps.store.reserve(ipBucket, LIMITS.perIpDay, dayEnd))) return json(429, { error: 'rate_limited' })
  // The global cap is decided before anything that depends on the address, so "unavailable" is
  // the same answer for every address.
  if (!(await deps.store.reserve(globalBucket, deps.globalDailyCap, dayEnd))) return json(503, { error: 'unavailable' })
  // Suppressed and over-limit addresses get the success answer, so the form cannot be used to
  // learn whether an address is on the do-not-email list or has been mailed already. Units that
  // were reserved for a request that sends nothing are given back.
  if (await deps.store.isSuppressed(emailKey)) {
    await deps.store.release(globalBucket)
    return ACCEPTED()
  }
  if (!(await deps.store.reserve(dayBucket, LIMITS.perAddressDay, dayEnd))) {
    await deps.store.release(globalBucket)
    return ACCEPTED()
  }
  if (!(await deps.store.reserve(monthBucket, LIMITS.perAddress30Days, windowEnd))) {
    await deps.store.release(globalBucket)
    await deps.store.release(dayBucket)
    return ACCEPTED()
  }

  // Confirm-first: this request sends only a fixed-text email with a confirmation link. The files
  // are built and sent when that link is used. The answer goes back now and the sending happens
  // afterwards, so a request that sends and one that does not look the same from outside.
  const confirmMail = composeConfirmMail({
    to: email,
    newsletter,
    confirmUrl: `${deps.origin}/api/confirm#${linkToken}`,
    blockUrl: `${deps.origin}/api/forget#${await blockToken(deps.hashSecret, emailKey)}`,
    idempotencyKey: deps.randomId(),
  })
  deps.defer(deps.send(confirmMail).catch(() => false).then(async (sent) => {
    if (sent) return
    await deps.store.release(globalBucket)
    await deps.store.release(dayBucket)
    await deps.store.release(monthBucket)
  }).catch(() => {}))
  return ACCEPTED()
}

const CONFIRM_PAGE = `<p>Press the button to receive the files you asked for at Policymaker. Nothing is sent or saved until you do.</p>
<form method="post" action="/api/confirm"><input type="hidden" id="token" name="token">
<button type="submit">Confirm and send my files</button></form>
<p>If you did not ask for these files, close this page. The link stops working after 24 hours.</p>
<script>if(location.hash.length>1){document.getElementById('token').value=location.hash.slice(1)}</script>`

/** The owner of the address used the confirmation link: now build, send and record. */
async function confirm(request: Request, deps: Deps): Promise<Response> {
  if (request.method === 'GET') return page(200, 'Confirm your request', CONFIRM_PAGE)
  const refused = () => page(400, 'Link not accepted', '<p>This confirmation link is not valid or has expired. Go back to Policymaker and ask again, or download the files there.</p>')
  if (!deps.enabled) return page(503, 'Email is unavailable', '<p>Email delivery is switched off right now. You can download the files at Policymaker instead.</p>')
  const bytes = await readLimited(request, MAX_LINK_TOKEN + 1024)
  if (bytes === null) return refused()
  const token = (new URLSearchParams(new TextDecoder().decode(bytes)).get('token') ?? '').trim()
  if (!/^[A-Za-z0-9_-]{40,6000}$/.test(token)) return refused()
  const sealed = await openRequest(deps.hashSecret, token)
  const now = deps.now()
  if (!sealed || typeof sealed.expires !== 'number' || sealed.expires < now.getTime()) return refused()
  // The link is authenticated, and the request was validated when it was made; validate again
  // anyway, so the generator only ever sees input that has passed the current schema.
  const parsed = parseEmailRequest({ email: sealed.email, newsletter: sealed.newsletter, turnstileToken: '', honeypot: '', configuration: sealed.configuration })
  if (!parsed.ok) return refused()
  const { email, newsletter, configuration } = parsed.value
  const emailKey = await hmacHex(deps.hashSecret, `email:${normalizeForLimits(email)}`)
  if (await deps.store.isSuppressed(emailKey)) return refused()

  // Each link works once. The reservation is atomic, so two clicks cannot both send.
  const usedBucket = `confirm:${await sha256Hex(token)}`
  if (!(await deps.store.reserve(usedBucket, 1, new Date(sealed.expires + DAY_MS).toISOString()))) {
    return page(200, 'Already confirmed', '<p>This link has already been used. Check your inbox, and your spam folder, for the files.</p>')
  }
  const sent = await deliver(deps, { email, emailKey, newsletter, configuration, now }).catch(() => false)
  if (!sent) {
    await deps.store.release(usedBucket)
    return page(502, 'Could not send', '<p>The email could not be sent. Try the link again in a few minutes, or download the files at Policymaker.</p>')
  }
  return page(200, 'Your files are on their way', '<p>We have emailed the files to you. Check your spam folder if they do not arrive in a few minutes.</p>')
}

async function deliver(
  deps: Deps,
  job: { email: string; emailKey: string; newsletter: boolean; configuration: PolicyConfiguration; now: Date },
): Promise<boolean> {
  const id = deps.randomId()
  const forgetToken = deps.randomId() + deps.randomId()
  const files = buildPolicyBundleFiles(job.configuration, job.now)
  const zip = zipSync(
    Object.fromEntries([[NOTICE_NAME, NOTICE], ...Object.entries(files)].map(([name, content]) => [name, strToU8(content)])),
    { level: 6 },
  )
  const sent = await deps
    .send(composeMail({
      to: job.email,
      newsletter: job.newsletter,
      forgetUrl: `${deps.origin}/api/forget#${forgetToken}`,
      zipBase64: toBase64(zip),
      idempotencyKey: id,
    }))
    .catch(() => false)
  if (!sent) return false

  const at = job.now.toISOString()
  await deps.store.insertSignup({
    id,
    email: job.email,
    emailKey: job.emailKey,
    createdAt: at,
    newsletter: job.newsletter,
    consentVersion: CONSENT_VERSION,
    forgetHash: await sha256Hex(forgetToken),
  })
  if (job.newsletter) await deps.store.queueGhost(id, job.email, 'add', at)
  return true
}

// The delete link carries its token after "#", which browsers never send to a server, so the
// token stays out of request logs. A GET only shows this page; nothing changes until the POST.
const FORGET_PAGE = `<p>Use the buttons below to remove your address from Policymaker's records, or to block Policymaker from emailing it. The second button works even if nothing has been saved yet.</p>
<form method="post" action="/api/forget"><p><label for="token">Delete code from your email link</label><br><input type="text" id="token" name="token" autocomplete="off" required></p>
<button type="submit" name="mode" value="delete">Delete my record</button>
<button type="submit" name="mode" value="suppress" class="quiet">Delete it and never email this address again</button></form>
<p>This deletes every Policymaker record for your address. If you ticked the newsletter box, it also removes the newsletter subscription that came from Policymaker. "Never email this address again" keeps a keyed fingerprint of the address, not the address itself, so we can honor it.</p>
<script>if(location.hash.length>1){document.getElementById('token').value=location.hash.slice(1)}</script>`

async function forget(request: Request, deps: Deps): Promise<Response> {
  if (request.method === 'GET') return page(200, 'Delete my address', FORGET_PAGE)
  // No Origin check here. The delete code is the authorization, and this page is served with
  // "Referrer-Policy: no-referrer", under which browsers send "Origin: null" on the form post.
  const bytes = await readLimited(request, 2048)
  if (bytes === null) return page(413, 'Request not accepted', '<p>That request was too large.</p>')
  const form = new URLSearchParams(new TextDecoder().decode(bytes))
  const token = (form.get('token') ?? '').trim()
  const done = page(200, 'Done', '<p>If that code was valid, the record is deleted. This cannot be undone.</p>')
  if (!/^[a-z0-9-]{16,200}$/i.test(token)) return done
  // A block link from a confirmation email: there may be no record yet, only an address to block.
  const block = /^block-([0-9a-f]{64})-([0-9a-f]{64})$/.exec(token)
  if (block) {
    const [, emailKey, signature] = block as unknown as [string, string, string]
    if (signature === (await hmacHex(deps.hashSecret, `block:${emailKey}`)) && form.get('mode') === 'suppress') {
      await deps.store.suppress(emailKey, deps.now().toISOString())
    }
    return done
  }
  const removed = await deps.store.forget(await sha256Hex(token))
  if (!removed) return done
  const at = deps.now().toISOString()
  for (const email of removed.newsletterEmails) await deps.store.queueGhost(deps.randomId(), email, 'remove', at)
  if (form.get('mode') === 'suppress') await deps.store.suppress(removed.emailKey, at)
  return done
}

/** Every /api/* path is answered here. Nothing under /api/ is ever passed on to the static site. */
export async function handle(request: Request, deps: Deps): Promise<Response> {
  const { pathname } = new URL(request.url)
  try {
    if (pathname === '/api/email-artifacts') {
      return request.method === 'POST' ? await emailArtifacts(request, deps) : json(405, { error: 'method' })
    }
    if (pathname === '/api/confirm') {
      return request.method === 'GET' || request.method === 'POST' ? await confirm(request, deps) : json(405, { error: 'method' })
    }
    if (pathname === '/api/forget') {
      return request.method === 'GET' || request.method === 'POST' ? await forget(request, deps) : json(405, { error: 'method' })
    }
    return json(404, { error: 'not_found' })
  } catch {
    // Deliberately no detail: errors here could otherwise echo addresses or provider messages.
    return json(500, { error: 'server' })
  }
}

async function verifyTurnstile(secret: string, origin: string, token: string): Promise<boolean> {
  if (!token) return false
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret, response: token }),
  })
  if (!response.ok) return false
  const result = (await response.json()) as { success?: boolean; hostname?: string; action?: string }
  return result.success === true && result.hostname === new URL(origin).hostname && result.action === 'email-artifacts'
}

export function depsFromEnv(env: Env, defer: Deps['defer']): Deps {
  const origin = env.ALLOWED_ORIGIN ?? ''
  const configured = Boolean(env.RESEND_API_KEY && env.MAIL_FROM && env.TURNSTILE_SECRET && env.HASH_SECRET && origin)
  return {
    enabled: env.EMAIL_ENABLED === 'on' && configured,
    origin,
    globalDailyCap: Number(env.GLOBAL_DAILY_CAP) > 0 ? Number(env.GLOBAL_DAILY_CAP) : LIMITS.globalDayDefault,
    hashSecret: env.HASH_SECRET ?? '',
    store: new D1Store(env.DB),
    send: resendSender({
      apiKey: env.RESEND_API_KEY ?? '',
      from: env.MAIL_FROM ?? '',
      replyTo: env.MAIL_REPLY_TO ?? 'hello@disclose.io',
    }),
    verifyHuman: (token) => verifyTurnstile(env.TURNSTILE_SECRET ?? '', origin, token),
    defer,
    now: () => new Date(),
    randomId: () => crypto.randomUUID(),
  }
}

export default {
  fetch(request: Request, env: Env, ctx: { waitUntil(work: Promise<unknown>): void }): Promise<Response> {
    return handle(request, depsFromEnv(env, (work) => ctx.waitUntil(work)))
  },
  /** Daily: enforce the 12-month retention and clear expired limit buckets. */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    const now = new Date()
    await new D1Store(env.DB).prune(new Date(now.getTime() - RETENTION_DAYS * DAY_MS).toISOString(), now.toISOString())
  },
}
