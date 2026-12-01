# Architecture

policymaker is a client-only Vue 3 application that compiles to static files. It has no application backend, account system, database, or browser persistence.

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

## Static delivery and privacy

The production bundle contains only static assets. Configuration is not written to local storage, session storage, IndexedDB, a cookie, or a backend. The theme choice is held the same way, in memory for the visit. Generated downloads are assembled locally with browser object URLs.

Analytics go to GA4 and PostHog through one function, `trackEvent` in `src/domain/analytics.ts`. Events carry only enumerated wizard answers (locale, channel count, CVD days, artifact, format) and the `policy_id` hash, never typed values. PostHog runs with `persistence: 'memory'` (no cookie or storage), autocapture, dead clicks and heatmaps off, and session replay on with all inputs masked (rendered text such as the policy preview is recorded), configured in `index.html`.

`scripts/check-architecture.ts` guards the no-backend, no-runtime-policy-fetch, and no-persistence boundaries. `scripts/check-legacy.ts` prevents old Nuxt surfaces or duplicate runtime policy templates from returning.

## Change map

- Policy wording or translation: change DIOTerms, then update the submodule.
- Artifact format or validation: change `src/domain/` and its tests.
- Wizard behavior: change state, components/views, and router/component tests.
- Look and feel: change tokens and rules in `src/styles.css`, and the page frame in `src/App.vue`. Check both themes.
- Public copy: change `src/content/` or the relevant view.
- Route inventory or metadata: change the generator/public assets and `scripts/verify-dist.ts`.
- Deployment: change `.github/workflows/deploy.yml` and update `docs/DEPLOYMENT.md` in the same pull request.
