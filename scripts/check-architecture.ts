import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Guards the app's privacy boundary.
 *
 * The browser app keeps nothing in storage and talks to a server in exactly one place: the
 * optional "Email me these files" box. This script fails the build if any other source file under
 * src/ gains a way to send data out, or if that one place grows a second call.
 *
 * It is a tripwire for accidents, not a proof: a static search can be evaded on purpose, and it
 * does not look at index.html, public/ or dependencies. A Content-Security-Policy is the
 * enforcement that a browser applies whatever this script misses.
 */
const projectRoot = process.cwd()
const failures: string[] = []

/** The single module allowed to call the network, and the single module allowed to add a script. */
const NETWORK_MODULE = 'src/domain/emailDelivery.ts'
const SCRIPT_LOADER = 'src/domain/turnstile.ts'
const SCRIPT_LOADER_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    return statSync(path).isDirectory() ? sourceFiles(path) : [path]
  })
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) ?? []).length

for (const path of sourceFiles(join(projectRoot, 'src'))) {
  if (!/\.(ts|vue)$/.test(path)) continue
  const file = relative(projectRoot, path)
  const source = readFileSync(path, 'utf8')

  for (const pattern of ['localStorage', 'sessionStorage', 'indexedDB']) {
    if (source.includes(pattern)) failures.push(`${pattern} persistence found in ${file}`)
  }
  for (const pattern of ['XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource', 'new Image', 'new Worker', 'importScripts']) {
    if (source.includes(pattern)) failures.push(`${pattern} found in ${file}`)
  }
  // Markup that makes the browser request something by itself.
  for (const [label, pattern] of [
    ['iframe', /<iframe\b/i],
    ['link ping', /\sping\s*=/i],
    ['remote import', /import\(\s*(?:\/\*[^*]*\*\/\s*)?['"`]https?:/],
    ['remote image or media source', /<(?:img|video|audio|source|embed|object)\b[^>]*\s(?:src|data)\s*=\s*["']https?:/i],
    ['form posting elsewhere', /<form\b[^>]*\saction\s*=/i],
  ] as const) {
    if (pattern.test(source)) failures.push(`${label} found in ${file}`)
  }

  // Any mention of fetch counts, so "fetch?.(", "fetch.call(" and "const f = fetch" are caught too.
  const fetchCalls = count(source.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ''), /\bfetch\b/g)
  if (file === NETWORK_MODULE) {
    if (fetchCalls !== 1) failures.push(`${file} must mention fetch exactly once, found ${fetchCalls}`)
    if (!source.includes('fetch(config.endpoint,')) failures.push(`${file} must call only the configured endpoint`)
    if (!source.includes(String.raw`/^\/api\/[a-z-]+$/`)) failures.push(`${file} must restrict the endpoint to a same-origin /api/ path`)
    if (/https?:\/\//.test(source)) failures.push(`${file} must not name any absolute URL`)
  } else if (fetchCalls > 0) {
    failures.push(`network fetch found in ${file}`)
  }

  // createElement may only take a plain lower-case tag name, and only the loader may make a script.
  const created = [...source.matchAll(/createElement\(\s*([^)]*)\)/g)].map((match) => match[1]!.trim())
  for (const argument of created) {
    if (!/^'[a-z]+'$/.test(argument)) failures.push(`createElement with a non-literal tag (${argument}) found in ${file}`)
    else if (/^'(?:iframe|img|link|form|object|embed)'$/.test(argument)) failures.push(`createElement(${argument}) found in ${file}`)
  }
  const scriptTags = created.filter((argument) => argument === "'script'").length
  if (file === SCRIPT_LOADER) {
    if (scriptTags !== 1) failures.push(`${file} must create exactly one script element, found ${scriptTags}`)
    const urls = source.match(/https?:\/\/[^\s'"`]+/g) ?? []
    if (urls.length !== 1 || urls[0] !== SCRIPT_LOADER_URL) failures.push(`${file} may load only ${SCRIPT_LOADER_URL}`)
  } else if (scriptTags > 0) {
    failures.push(`dynamic script loading found in ${file}`)
  }
}

const packageJson = readFileSync(join(projectRoot, 'package.json'), 'utf8')
for (const serverDependency of ['express', 'fastify', 'hono', 'koa']) {
  if (new RegExp(`"${serverDependency}"\\s*:`).test(packageJson)) {
    failures.push(`server dependency found: ${serverDependency}`)
  }
}

if (failures.length > 0) {
  console.error(failures.join('\n'))
  process.exit(1)
}

// Scope: source files under src/. Scripts that index.html itself loads (analytics) are outside it.
console.log('Privacy boundary holds: no browser persistence, and app code makes one network call (the optional email box).')
