-- Policymaker email feature. No policy answers are stored anywhere in this database.
CREATE TABLE IF NOT EXISTS signups (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,            -- the address as typed; delivery target and the record itself
  email_key TEXT NOT NULL,        -- keyed hash of the normalized address, for limits
  created_at TEXT NOT NULL,       -- ISO time; rows older than 12 months are deleted by the cron
  newsletter INTEGER NOT NULL,    -- 1 when the newsletter box was ticked
  consent_version TEXT NOT NULL,  -- which wording the form showed
  forget_hash TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS signups_created ON signups (created_at);

CREATE TABLE IF NOT EXISTS quota (
  bucket TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);

-- "Never email this address again": keyed hashes only, no addresses.
CREATE TABLE IF NOT EXISTS suppress (
  email_key TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);

-- Newsletter adds and removals, applied to the blog.disclose.io member list by a separate job
-- that runs outside Cloudflare, so the Ghost admin key never lives in this Worker.
CREATE TABLE IF NOT EXISTS ghost_queue (
  id TEXT PRIMARY KEY,
  email TEXT,
  action TEXT NOT NULL CHECK (action IN ('add', 'remove')),
  created_at TEXT NOT NULL,
  done_at TEXT
);
