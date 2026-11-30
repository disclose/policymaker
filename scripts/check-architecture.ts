import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Guards the app's privacy boundary.
 *
 * The browser app keeps nothing in storage and talks to a server in exactly one place: the
 * optional "Email me these files" box. This script fails the build if any other source file under
 * src/ gains a way to send data out, or if that one place grows a second call.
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
  for (const pattern of ['XMLHttpRequest', 'sendBeacon', 'WebSocket', 'EventSource']) {
    if (source.includes(pattern)) failures.push(`${pattern} found in ${file}`)
  }

  const fetchCalls = count(source, /\bfetch\s*\(/g)
  if (file === NETWORK_MODULE) {
    if (fetchCalls !== 1) failures.push(`${file} must contain exactly one fetch call, found ${fetchCalls}`)
    if (!source.includes('fetch(config.endpoint,')) failures.push(`${file} must call only the configured endpoint`)
    if (!source.includes(String.raw`/^\/api\/[a-z-]+$/`)) failures.push(`${file} must restrict the endpoint to a same-origin /api/ path`)
    if (/https?:\/\//.test(source)) failures.push(`${file} must not name any absolute URL`)
  } else if (fetchCalls > 0) {
    failures.push(`network fetch found in ${file}`)
  }

  const scriptTags = count(source, /createElement\(\s*['"`]script['"`]\s*\)/g)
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

console.log('Privacy boundary holds: no browser persistence, and one network call (the optional email box).')
