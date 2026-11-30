/**
 * Storage for the email feature. Policy answers are never stored: only the address, the date and
 * what the person agreed to. Two implementations share this interface: D1 in production and an
 * in-memory one for tests and local runs.
 */
export type Signup = {
  id: string
  email: string
  emailKey: string
  createdAt: string
  newsletter: boolean
  consentVersion: string
  forgetHash: string
}

export type GhostAction = 'add' | 'remove'

export interface Store {
  /** Atomically take one unit from a bucket. False when the bucket is already at its limit. */
  reserve(bucket: string, limit: number, expiresAt: string): Promise<boolean>
  isSuppressed(emailKey: string): Promise<boolean>
  suppress(emailKey: string, at: string): Promise<void>
  insertSignup(signup: Signup): Promise<void>
  /** Deletes the signup for this forget token and returns what was deleted, if anything. */
  forget(forgetHash: string): Promise<Pick<Signup, 'email' | 'emailKey' | 'newsletter'> | null>
  queueGhost(id: string, email: string, action: GhostAction, at: string): Promise<void>
  /** Retention: drop signups created before `signupsBefore` and expired limit buckets. */
  prune(signupsBefore: string, now: string): Promise<void>
}

// Minimal shape of Cloudflare D1, declared here so the project needs no extra dependency.
export interface D1Statement {
  bind(...values: unknown[]): D1Statement
  first<T = Record<string, unknown>>(): Promise<T | null>
  run(): Promise<unknown>
}
export interface D1Like {
  prepare(sql: string): D1Statement
}

export class D1Store implements Store {
  constructor(private readonly db: D1Like) {}

  async reserve(bucket: string, limit: number, expiresAt: string): Promise<boolean> {
    // One statement, so two requests racing for the last unit cannot both win.
    const row = await this.db
      .prepare(
        `INSERT INTO quota (bucket, n, expires_at) VALUES (?1, 1, ?2)
         ON CONFLICT (bucket) DO UPDATE SET n = n + 1 WHERE quota.n < ?3
         RETURNING n`,
      )
      .bind(bucket, expiresAt, limit)
      .first<{ n: number }>()
    return row !== null && limit >= 1
  }

  async isSuppressed(emailKey: string): Promise<boolean> {
    return (await this.db.prepare('SELECT 1 AS hit FROM suppress WHERE email_key = ?1').bind(emailKey).first()) !== null
  }

  async suppress(emailKey: string, at: string): Promise<void> {
    await this.db.prepare('INSERT OR IGNORE INTO suppress (email_key, created_at) VALUES (?1, ?2)').bind(emailKey, at).run()
  }

  async insertSignup(signup: Signup): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO signups (id, email, email_key, created_at, newsletter, consent_version, forget_hash)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
      )
      .bind(signup.id, signup.email, signup.emailKey, signup.createdAt, signup.newsletter ? 1 : 0, signup.consentVersion, signup.forgetHash)
      .run()
  }

  async forget(forgetHash: string): Promise<Pick<Signup, 'email' | 'emailKey' | 'newsletter'> | null> {
    const row = await this.db
      .prepare('DELETE FROM signups WHERE forget_hash = ?1 RETURNING email, email_key, newsletter')
      .bind(forgetHash)
      .first<{ email: string; email_key: string; newsletter: number }>()
    return row ? { email: row.email, emailKey: row.email_key, newsletter: row.newsletter === 1 } : null
  }

  async queueGhost(id: string, email: string, action: GhostAction, at: string): Promise<void> {
    await this.db
      .prepare('INSERT INTO ghost_queue (id, email, action, created_at) VALUES (?1, ?2, ?3, ?4)')
      .bind(id, email, action, at)
      .run()
  }

  async prune(signupsBefore: string, now: string): Promise<void> {
    await this.db.prepare('DELETE FROM signups WHERE created_at < ?1').bind(signupsBefore).run()
    await this.db.prepare('DELETE FROM quota WHERE expires_at < ?1').bind(now).run()
    await this.db.prepare('DELETE FROM ghost_queue WHERE done_at IS NOT NULL AND done_at < ?1').bind(signupsBefore).run()
  }
}

export class MemoryStore implements Store {
  quota = new Map<string, { n: number; expiresAt: string }>()
  suppressed = new Set<string>()
  signups: Signup[] = []
  ghost: Array<{ id: string; email: string; action: GhostAction; at: string }> = []

  async reserve(bucket: string, limit: number, expiresAt: string): Promise<boolean> {
    const current = this.quota.get(bucket)
    if ((current?.n ?? 0) >= limit) return false
    this.quota.set(bucket, { n: (current?.n ?? 0) + 1, expiresAt })
    return true
  }
  async isSuppressed(emailKey: string): Promise<boolean> {
    return this.suppressed.has(emailKey)
  }
  async suppress(emailKey: string): Promise<void> {
    this.suppressed.add(emailKey)
  }
  async insertSignup(signup: Signup): Promise<void> {
    this.signups.push(signup)
  }
  async forget(forgetHash: string): Promise<Pick<Signup, 'email' | 'emailKey' | 'newsletter'> | null> {
    const index = this.signups.findIndex((signup) => signup.forgetHash === forgetHash)
    if (index < 0) return null
    const [signup] = this.signups.splice(index, 1)
    return { email: signup!.email, emailKey: signup!.emailKey, newsletter: signup!.newsletter }
  }
  async queueGhost(id: string, email: string, action: GhostAction, at: string): Promise<void> {
    this.ghost.push({ id, email, action, at })
  }
  async prune(signupsBefore: string, now: string): Promise<void> {
    this.signups = this.signups.filter((signup) => signup.createdAt >= signupsBefore)
    for (const [bucket, value] of this.quota) if (value.expiresAt < now) this.quota.delete(bucket)
  }
}
