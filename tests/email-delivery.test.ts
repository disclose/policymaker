import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import EmailArtifacts from '@/components/EmailArtifacts.vue'
import { emailDeliveryConfig, requestEmailDelivery } from '@/domain/emailDelivery'
import * as turnstile from '@/domain/turnstile'
import { usePolicymaker } from '@/state/policymaker'

const config = { endpoint: '/api/email-artifacts', turnstileSiteKey: 'site-key' }

function fillWizard() {
  const { configuration } = usePolicymaker()
  configuration.organizationName = 'Example Widgets Ltd'
  configuration.channels = [{ type: 'email', prefix: 'mailto:', address: 'security@example.com' }]
  configuration.hostUrl = { type: 'url', prefix: 'https://', address: 'example.com/security' }
  return configuration
}

describe('email delivery configuration', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('is off unless a build turns it on, so a fork never inherits the hosted service', () => {
    expect(emailDeliveryConfig()).toBeNull()
  })

  it('is on only with a same-origin /api/ path and a site key', () => {
    vi.stubEnv('VITE_TURNSTILE_SITE_KEY', 'site-key')
    vi.stubEnv('VITE_EMAIL_API', 'https://elsewhere.example/api/email-artifacts')
    expect(emailDeliveryConfig()).toBeNull()
    vi.stubEnv('VITE_EMAIL_API', '/api/email-artifacts')
    expect(emailDeliveryConfig()).toEqual(config)
  })
})

describe('requestEmailDelivery', () => {
  it('posts the answers and the address to the one endpoint and maps the reply', async () => {
    const configuration = fillWizard()
    const fetchMock = vi.fn(async () => new Response('{}', { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await requestEmailDelivery(config, {
      email: ' person@example.org ', newsletter: true, turnstileToken: 'token', honeypot: '', configuration,
    })

    expect(outcome).toBe('accepted')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/email-artifacts')
    expect(init.credentials).toBe('omit')
    const sent = JSON.parse(String(init.body))
    expect(Object.keys(sent).sort()).toEqual(['configuration', 'email', 'honeypot', 'newsletter', 'turnstileToken'])
    expect(sent.email).toBe('person@example.org')
    expect(sent.configuration.organizationName).toBe('Example Widgets Ltd')
    vi.unstubAllGlobals()
  })

  it.each([[400, 'invalid'], [403, 'check_failed'], [429, 'rate_limited'], [503, 'unavailable'], [500, 'failed']])(
    'maps status %i to %s',
    async (status, expected) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })))
      expect(await requestEmailDelivery(config, {
        email: 'a@example.org', newsletter: false, turnstileToken: 't', honeypot: '', configuration: fillWizard(),
      })).toBe(expected)
      vi.unstubAllGlobals()
    },
  )
})

describe('EmailArtifacts box', () => {
  let solveCheck: (token: string) => void
  let loadSpy: ReturnType<typeof vi.spyOn>
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fillWizard()
    loadSpy = vi.spyOn(turnstile, 'loadTurnstile').mockResolvedValue({
      render: (_container, options) => { solveCheck = options.callback; return 'widget-1' },
      reset: vi.fn(),
    })
    fetchMock = vi.fn(async () => new Response('{}', { status: 202 }))
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('loads nothing and sends nothing until the visitor opens it', () => {
    const wrapper = mount(EmailArtifacts, { props: { config } })
    expect(wrapper.find('form').exists()).toBe(false)
    expect(loadSpy).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('opens with the newsletter box ticked and sends only on Send', async () => {
    const wrapper = mount(EmailArtifacts, { props: { config }, attachTo: document.body })
    await wrapper.get('button').trigger('click')
    await nextTick()
    await nextTick()

    expect(loadSpy).toHaveBeenCalledTimes(1)
    const checkbox = wrapper.get('input[type="checkbox"]').element as HTMLInputElement
    expect(checkbox.checked).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()

    await wrapper.get('#email-artifacts-address').setValue('person@example.org')
    solveCheck('token-1')
    await nextTick()
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(wrapper.get('[role="status"]').text()).toContain('a confirmation email will arrive'))

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))
    expect(sent).toMatchObject({ email: 'person@example.org', newsletter: true, turnstileToken: 'token-1' })
    // Analytics learn the outcome and the choice, never the address.
    expect(window.gtag).toHaveBeenCalledWith('event', 'email_artifacts_request', { outcome: 'accepted', newsletter: true })
    expect(JSON.stringify((window.gtag as unknown as { mock: { calls: unknown[] } }).mock.calls)).not.toContain('person@example.org')
    wrapper.unmount()
  })

  it('will not send without a valid address and a passed check', async () => {
    const wrapper = mount(EmailArtifacts, { props: { config }, attachTo: document.body })
    await wrapper.get('button').trigger('click')
    await nextTick()
    await nextTick()
    await wrapper.get('#email-artifacts-address').setValue('not-an-address')
    await wrapper.get('form').trigger('submit')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Enter a complete email address.')
    wrapper.unmount()
  })
})
