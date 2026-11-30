import { strToU8, zipSync } from 'fflate'

import { buildPolicyBundleFiles } from '@/domain/bundle'

import { composeMail, NOTICE, NOTICE_NAME, resendSender, type SendMail } from './mail'
import { MAX_BODY_BYTES, normalizeForLimits, parseEmailRequest } from './schema'
import { D1Store, type D1Like, type Store } from './store'

/**
 * Backend for Policymaker's optional "Email me these files" box. It is the only server-side code
 * in the project and runs only when a visitor uses that box.
 *
 * It rebuilds the files from the validated answers with the same generator the browser uses, so a
 * caller cannot make it send an arbitrary attachment. It stores the address, the date and the
 * newsletter choice, and never the answers.
 */
export const CONSENT_VERSION = '2026-11-30'
export const LIMITS = { perIpDay: 5, perAddressDay: 2, perAddress30Days: 3, globalDayDefault: 200 }
const RETENTION_DAYS = 365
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

/** IPv6 addresses are grouped by /64, since one subscriber holds the whole block. */
export function clientNetwork(request: Request): string {
  const ip = (request.headers.get('CF-Connecting-IP') ?? '').trim().toLowerCase()
  if (!ip) return 'unknown'
  if (!ip.includes(':')) return ip
  const [head = '', tail = ''] = ip.split('::')
  const groups = head.split(':').filter(Boolean)
  const missing = 8 - groups.length - tail.split(':').filter(Boolean).length
  const full = [...groups, ...Array(Math.max(missing, 0)).fill('0'), ...tail.split(':').filter(Boolean)]
  return full.slice(0, 4).join(':') + '::/64'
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

  if (!(await deps.store.reserve(`ip:${networkKey}`, LIMITS.perIpDay, dayEnd))) return json(429, { error: 'rate_limited' })
  // Suppressed and over-limit addresses get the success answer, so the form cannot be used to
  // learn whether an address is on the do-not-email list or has been mailed already.
  if (await deps.store.isSuppressed(emailKey)) return ACCEPTED()
  if (!(await deps.store.reserve(`addr:${emailKey}:${day}`, LIMITS.perAddressDay, dayEnd))) return ACCEPTED()
  const windowEnd = new Date((window30 + 2) * 30 * DAY_MS).toISOString()
  if (!(await deps.store.reserve(`addr30:${emailKey}:${window30}`, LIMITS.perAddress30Days, windowEnd))) return ACCEPTED()
  if (!(await deps.store.reserve(`global:${day}`, deps.globalDailyCap, dayEnd))) return json(503, { error: 'unavailable' })

  const id = deps.randomId()
  const forgetToken = deps.randomId() + deps.randomId()
  const files = buildPolicyBundleFiles(configuration, now)
  const zip = zipSync(
    Object.fromEntries([[NOTICE_NAME, NOTICE], ...Object.entries(files)].map(([name, content]) => [name, strToU8(content)])),
    { level: 6 },
  )

  const sent = await deps
    .send(composeMail({
      to: email,
      newsletter,
      forgetUrl: `${deps.origin}/api/forget#${forgetToken}`,
      zipBase64: toBase64(zip),
      idempotencyKey: id,
    }))
    .catch(() => false)
  if (!sent) return json(502, { error: 'send_failed' })

  const at = now.toISOString()
  await deps.store.insertSignup({
    id,
    email,
    emailKey,
    createdAt: at,
    newsletter,
    consentVersion: CONSENT_VERSION,
    forgetHash: await sha256Hex(forgetToken),
  })
  if (newsletter) await deps.store.queueGhost(id, email, 'add', at)
  return ACCEPTED()
}

// The delete link carries its token after "#", which browsers never send to a server, so the
// token stays out of request logs. A GET only shows this page; nothing changes until the POST.
const FORGET_PAGE = `<p>Use the buttons below to remove your address from Policymaker's records.</p>
<form method="post" action="/api/forget"><p><label for="token">Delete code from your email link</label><br><input type="text" id="token" name="token" autocomplete="off" required></p>
<button type="submit" name="mode" value="delete">Delete my record</button>
<button type="submit" name="mode" value="suppress" class="quiet">Delete it and never email this address again</button></form>
<p>If you ticked the newsletter box, deleting your record also removes the newsletter subscription that came from Policymaker. "Never email this address again" keeps a keyed fingerprint of the address, not the address itself, so we can honor it.</p>
<script>if(location.hash.length>1){document.getElementById('token').value=location.hash.slice(1)}</script>`

async function forget(request: Request, deps: Deps): Promise<Response> {
  if (request.method === 'GET') return page(200, 'Delete my address', FORGET_PAGE)
  if (request.headers.get('Origin') !== deps.origin) return page(403, 'Request not accepted', '<p>Open the link from your email again and retry.</p>')
  const bytes = await readLimited(request, 2048)
  if (bytes === null) return page(413, 'Request not accepted', '<p>That request was too large.</p>')
  const form = new URLSearchParams(new TextDecoder().decode(bytes))
  const token = (form.get('token') ?? '').trim()
  const done = page(200, 'Done', '<p>If that code was valid, the record is deleted. This cannot be undone.</p>')
  if (!/^[a-z0-9-]{16,200}$/i.test(token)) return done
  const removed = await deps.store.forget(await sha256Hex(token))
  if (!removed) return done
  const at = deps.now().toISOString()
  if (removed.newsletter) await deps.store.queueGhost(deps.randomId(), removed.email, 'remove', at)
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

export function depsFromEnv(env: Env): Deps {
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
    now: () => new Date(),
    randomId: () => crypto.randomUUID(),
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handle(request, depsFromEnv(env))
  },
  /** Daily: enforce the 12-month retention and clear expired limit buckets. */
  async scheduled(_event: unknown, env: Env): Promise<void> {
    const now = new Date()
    await new D1Store(env.DB).prune(new Date(now.getTime() - RETENTION_DAYS * DAY_MS).toISOString(), now.toISOString())
  },
}
