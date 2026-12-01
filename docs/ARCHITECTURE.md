# Architecture

policymaker is a Vue 3 application that compiles to static files. It has no account system and no browser persistence, and the wizard runs entirely in the browser. There is one optional server-side piece, described under [Optional email delivery](#optional-email-delivery): a small endpoint that emails the generated files to a visitor who asks for them.

## Policy and artifact flow

```mermaid
flowchart LR
  D["Pinned vendor/dioterms submodule"] --> G["Build-time policy generator"]
  G --> T["Generated typed policy module"]
  T --> A["Semantic availability checks"]
  A --> S["In-memory wizard state"]
  S --> R["Pure artifact generators"]
  R --> U["Preview and downloads"]
  U --> Z["Static GitHub Pages deployment"]
```

1. `.gitmodules` pins DIOTerms at `vendor/dioterms`.
2. `scripts/generate-policy-source.ts` reads `terms/languages.json` and all supported policy families from that checkout.
3. The generator strips only the upstream provenance comment and emits `src/generated/policies.ts`. The file is ignored because the submodule is the source of truth.
4. `src/domain/policies.ts` evaluates semantic availability. Base VDPs require organization and disclosure-channel placeholders; coordinated-disclosure policies also require the window placeholder; duplicate cross-family bodies are rejected.
5. The wizard holds configuration in Vue reactive memory. Reloading the page resets it.
6. Pure domain functions generate policies, safe harbor, security.txt, DNS Security TXT, HTML/Markdown downloads, and the deployment ZIP.

`bun run policies:check` regenerates the expected module in memory and requires byte equality with the local generated file. Production builds always generate first.

## Application layers

| Layer | Location | Responsibility |
|---|---|---|
| Entrypoint and routing | `src/main.ts`, `src/router.ts` | Mount Vue and preserve the public route contract |
| Wizard state | `src/state/policymaker.ts` | In-memory answers, derived completion state, and route gating |
| Domain | `src/domain/` | Policy selection, URI/domain/language validation, artifact generation, ZIP creation, downloads, and analytics contracts |
| Page frame and styling | `src/App.vue`, `src/styles.css` | Top bar, centered layout, design tokens, and the light and dark themes |
| Components | `src/components/` | Accessible reusable controls, previews, progress, tabs, DNS rows, the logo mark, and the theme button |
| Email endpoint | `worker/` | The only server-side code: validates a request, rebuilds the files, emails them, records the address |
| Views | `src/views/` | Route-specific wizard and download composition |
| Guidance | `src/content/` | Explanatory product text; never canonical policy wording |
| Build scripts | `scripts/` | Policy ingestion, architecture/legacy gates, direct-route output, and distribution verification |

## Public route contract

Vite builds one single-page application. `scripts/generate-static-routes.ts` then writes direct static entries so GitHub Pages can serve every historical path without relying on a server rewrite:

- `/` — landing page, carries the introduction prose from `src/content/introduction.md`
- `/policymaker` — legacy path, redirects to `/`
- `/policymaker/introduction` — legacy path, redirects to `/`
- `/policymaker/organization`
- `/policymaker/settings`
- `/policymaker/download`
- `/policymaker/download/vdp`
- `/policymaker/download/safe-harbor-clause`
- `/policymaker/download/securitytxt`
- `/policymaker/download/dnssecuritytxt`

The two legacy paths stay in `ROUTES` so the static build still emits a 200-status entry for each; the router redirects them to `/`, where the introduction prose now lives. `404.html` provides the static-host fallback. Router guards send incomplete protected flows back to `/policymaker/organization`, the first input step.

## Standards boundaries

- Web contacts and policy locations must be valid HTTPS URLs. Bare emails normalize to `mailto:` and bare host inputs normalize to HTTPS where unambiguous.
- Reporting-language values are canonical BCP 47 tags and are emitted only when explicitly provided.
- security.txt expires 364 days after generation and is intended for HTTPS `/.well-known/security.txt` as UTF-8 `text/plain`.
- DNS records use `_security.<domain>` and include one `security_expires` value.
- Policy bodies always come from the pinned DIOTerms revision; application prose never becomes policy source.
- Typed values are inserted into policies as inert text. Policies are rendered with raw HTML allowed (the right-to-left templates need it), so `renderPolicy` writes angle brackets in typed values as entities and escapes square brackets in the organization name. A typed value cannot open a tag or form a link in the preview or in a downloaded file.

These contracts live in pure functions and are exercised with examples plus property-based tests.

## Presentation and theme

The look matches [lookup.disclose.io](https://lookup.disclose.io): the same fonts, color values, corner sizes, and top bar. All styling lives in one file, `src/styles.css`. Components carry no style blocks of their own.

- **Design tokens.** Colors, corner sizes, shadows, and fonts are custom properties on `:root`. Rules use the tokens, not literal colors.
- **Light is the default.** Every visitor starts in light, whatever their device is set to. The dark values apply only under `:root[data-theme='dark']`, on screen. Print always uses light.
- **Theme button.** `src/components/ThemeToggle.vue` sets `data-theme` on the root element. The choice is held in memory for the visit and is never written to browser storage, so a reload returns to light. This keeps the no-persistence boundary below intact.
- **The policy preview stays light in both themes.** `.term-content` redeclares the light tokens locally. A policy selected in the preview and pasted into a document must not carry dark-theme colors.
- **Page frame.** `src/App.vue` owns the top bar, the left column of wizard steps, and the footer. Below 900px the step list collapses to a one-line "Step N of 4" label.

The wizard steps stay vertical because `ProgressSteps.vue` sets the height of the progress line in code.

## Optional email delivery

The Download step can show an "Email me these files" box. It is off unless a build sets `VITE_EMAIL_API` and `VITE_TURNSTILE_SITE_KEY`, so a fork ships with no server and no third-party check.

**In the browser**

- Nothing is loaded or sent until the visitor opens the box. Opening it loads Cloudflare Turnstile, an abuse check, and the box says so before the click.
- Pressing Send makes the app's single network call (`src/domain/emailDelivery.ts`): the wizard answers, the email address and the newsletter choice go to a same-origin `/api/` path.
- Delivery is confirm-first. The visitor gets one email with a confirmation link, and the files follow only after that link is used.
- The newsletter box is ticked by default and can be unticked.

**On the server** (`worker/`, a Cloudflare Worker)

- The request is checked against a strict schema: exact keys, allowlisted values, length caps, no control or direction-override characters. The wizard's validators are for form feedback; the schema is the security boundary.
- A request sends only a fixed-text email with a confirmation link to the typed address. The answers travel inside that link, compressed and encrypted (AES-256-GCM), so nothing is stored while a request is unconfirmed, and a stranger whose address was typed receives nothing a requester wrote. The link works once and for 24 hours.
- When the link is used, the files are rebuilt from the validated answers with the same generator the browser uses (`buildPolicyBundleFiles`), emailed, and the address is recorded. The server never accepts a file from the caller, so it cannot be made to send an arbitrary attachment.
- The email's subject and body are fixed text. Nothing the requester typed appears outside the generated files, and the body says that disclose.io has not verified the requester or the contents.
- Stored, after confirmation only: the address, the date, the newsletter choice and the wording version. Not stored: the answers. Rows are deleted after 12 months by a daily job.
- Limits, each reserved atomically before sending: per network per day, per address per day and per 30 days, and a global daily cap. A switch (`EMAIL_ENABLED`) turns the endpoint off.
- The files email has a delete link, and the confirmation email has a link that blocks all future mail to the address before anything is saved. Link codes sit after `#`, so they never reach a server log. A GET shows a page and changes nothing; only the POST acts. "Never email this address again" keeps a keyed hash, not the address.
- Newsletter adds and removals go to a queue. A separate job outside Cloudflare applies them to the newsletter list, so that list's admin key is never in the Worker.

What this does not cover: the mail provider and the recipient's mail system keep their own copies of a sent message, for as long as they keep mail.

## Static delivery and privacy

The production bundle contains only static assets. Configuration is not written to local storage, session storage, IndexedDB or a cookie, and it is not stored on any server. It is sent to the email endpoint only when a visitor uses the optional email box. The theme choice is held the same way, in memory for the visit. Generated downloads are assembled locally with browser object URLs.

Analytics go to GA4 and PostHog through one function, `trackEvent` in `src/domain/analytics.ts`. Events carry only enumerated wizard answers (locale, channel count, CVD days, artifact, format) and the `policy_id` hash, never typed values. PostHog runs with `persistence: 'memory'` (no cookie or storage), autocapture, dead clicks and heatmaps off, and session replay on with all inputs masked (rendered text such as the policy preview is recorded), configured in `index.html`.

`scripts/check-architecture.ts` guards these boundaries: no browser storage, no runtime policy fetch, exactly one network call in app code (the email box, to a same-origin `/api/` path), exactly one dynamically loaded script (Turnstile), and none of the common accidental ways to send data out. It is a tripwire for accidents under `src/`, not a proof: it does not inspect `index.html` (which loads the analytics scripts), `public/` or dependencies. `scripts/check-legacy.ts` prevents old Nuxt surfaces or duplicate runtime policy templates from returning.

## Change map

- Policy wording or translation: change DIOTerms, then update the submodule.
- Artifact format or validation: change `src/domain/` and its tests.
- Wizard behavior: change state, components/views, and router/component tests.
- Look and feel: change tokens and rules in `src/styles.css`, and the page frame in `src/App.vue`. Check both themes.
- Email delivery: change `worker/` and `src/domain/emailDelivery.ts` together, with `tests/worker.test.ts`. Update the wording in the box, this file and the README in the same pull request.
- Public copy: change `src/content/` or the relevant view.
- Route inventory or metadata: change the generator/public assets and `scripts/verify-dist.ts`.
- Deployment: change `.github/workflows/deploy.yml` and update `docs/DEPLOYMENT.md` in the same pull request.
