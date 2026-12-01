import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { renderPolicy, renderVdp } from '@/domain/policies'
import { policySource } from '@/generated/policies'
import { renderMarkdown } from '@/markdown'
import { configurationFixture } from './fixtures'

/** Renders a policy the way the preview and the HTML download do, and parses the result. */
function rendered(configuration: ReturnType<typeof configurationFixture>, source?: string): HTMLElement {
  const markdown = source === undefined ? renderVdp(configuration) : renderPolicy(source, configuration)
  const container = document.createElement('div')
  container.innerHTML = renderMarkdown(markdown)
  return container
}

const ACTIVE = 'script, img, a, iframe, svg, object, embed, form, input, button, style, link, video, audio, meta, base'

function activeContent(container: HTMLElement): string[] {
  const found = [...container.querySelectorAll(ACTIVE)].map((element) => element.tagName.toLowerCase())
  for (const element of container.querySelectorAll('*')) {
    for (const attribute of element.getAttributeNames()) {
      if (attribute.toLowerCase().startsWith('on')) found.push(`${element.tagName.toLowerCase()}[${attribute}]`)
    }
  }
  return found
}

describe('typed values are inert in a rendered policy', () => {
  it.each([
    'Example Corp',
    "O'Reilly & Sons (UK), Inc.",
    'Société Générale',
    'A+B Co-op 24 *Group*',
  ])('inserts the ordinary name %s exactly as typed', (organizationName) => {
    const result = renderPolicy('{{organization}}', configurationFixture({ organizationName }))
    expect(result).toBe(organizationName)
  })

  it.each([
    ['an image tag with a script handler', '<img src=x onerror=alert(1)>'],
    ['a script tag', '<script>alert(1)</script>'],
    ['a Markdown link', '[Verify your account](https://evil.example)'],
    ['a Markdown image', '![](https://evil.example/pixel)'],
    ['an autolink', '<https://evil.example>'],
    ['a reference link', '[x][y]\n\n[y]: https://evil.example'],
  ])('renders %s in the organization name as plain text', (_label, organizationName) => {
    const container = rendered(configurationFixture({ organizationName }))
    expect(activeContent(container)).toEqual([])
    expect(container.textContent).toContain(organizationName.split('\n')[0]!.slice(0, 12))
  })

  it('renders markup typed into a reporting link as plain text', () => {
    const container = rendered(configurationFixture({
      channels: [{ type: 'url', prefix: 'https://', address: 'a.co/<svg/onload=alert(1)>' }],
    }))
    expect(activeContent(container)).toEqual([])
    expect(container.textContent).toContain('a.co/<svg/onload=alert(1)>')
  })

  it('never produces active content, whatever is typed as the organization name', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 200 }).map((value) => value.replaceAll('{', '')), (organizationName) => {
        const container = rendered(configurationFixture({ organizationName }), 'Policy of {{organization}}.\n\n{{organization}}')
        expect(activeContent(container)).toEqual([])
      }),
      { numRuns: 500 },
    )
  })

  it('keeps the markup that right-to-left policy templates rely on', () => {
    const locales = policySource.locales as readonly string[]
    const rightToLeft = locales.find((locale) =>
      (policySource.policies.vdp as Record<string, string>)[locale]?.includes("dir='rtl'"),
    )
    expect(rightToLeft, 'expected at least one right-to-left policy template').toBeDefined()
    const container = rendered(configurationFixture({ language: rightToLeft as never, cvdTimelineDays: 0 }))
    expect(container.querySelector('[dir="rtl"]')).not.toBeNull()
  })
})
