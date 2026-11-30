# Policymaker email endpoint

The only server-side code in this project. It runs when a visitor uses the optional "Email me these files" box on the Download step, and at no other time. The design and its privacy properties are described in [docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md#optional-email-delivery).

## Endpoints

| Path | Method | What it does |
|---|---|---|
| `/api/email-artifacts` | POST | Validates the answers and emails a confirmation link to the address. Sends no files and saves nothing |
| `/api/confirm` | GET | Shows the confirm page. Changes nothing |
| `/api/confirm` | POST | For a valid, unused link: rebuilds the files, emails them as a ZIP, records the address |
| `/api/forget` | GET | Shows the delete page. Changes nothing |
| `/api/forget` | POST | Deletes every record for a delete code's address; optionally blocks future mail to it. Also accepts the block link from a confirmation email |
| any other `/api/*` | any | 404. Nothing under `/api/` is passed to the static site |

## Settings

| Name | Kind | Purpose |
|---|---|---|
| `DB` | D1 binding | Tables in `schema.sql` |
| `EMAIL_ENABLED` | variable | Must be `on`. Anything else answers 503 |
| `ALLOWED_ORIGIN` | variable | Exact origin of the site, for example `https://policymaker.disclose.io` |
| `MAIL_FROM` | variable | Sender, on a domain verified at the mail provider |
| `MAIL_REPLY_TO` | variable | Optional. Defaults to `hello@disclose.io` |
| `GLOBAL_DAILY_CAP` | variable | Optional. Defaults to 200 emails a day |
| `RESEND_API_KEY` | secret | A sending-only key restricted to the sender's domain |
| `TURNSTILE_SECRET` | secret | Secret for the Turnstile widget whose site key the site is built with |
| `HASH_SECRET` | secret | Random value for the keyed hashes of addresses and networks, and for encrypting confirmation links. Changing it invalidates unconfirmed links |

The endpoint stays off until every one of the required values is present.

## Build and test

```bash
bun run worker:build      # writes worker/dist/worker.js
bun run test              # includes tests/worker.test.ts
```

## Limits

Per network (an IPv4 address or an IPv6 /48): 5 a day. Per address: 2 a day and 3 in a 30-day window. Everyone: the global daily cap, decided before anything that depends on the address. An address over its limit, or on the do-not-email list, gets the same answer as a success, and the answer is sent before the email is, so the form cannot be used to find out whether an address has been mailed. A request that ends without an email gives its reserved units back.

## What the server accepts

Typed values are checked against allowlists, because the HTML policy is rendered from Markdown with raw HTML enabled. An organization name may contain letters, digits, spaces and `. , & ' ( ) ! + -`. Addresses must be plain ASCII email addresses. Links must be HTTPS and free of quotes, brackets and angle brackets. A visitor whose answers fall outside this can still download the files.

## Reporting a problem

This endpoint is in scope for disclose.io's vulnerability disclosure policy. Please do not test it by sending mail to addresses that are not yours, or by exhausting the daily limits.
