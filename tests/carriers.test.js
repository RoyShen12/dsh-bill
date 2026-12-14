/**
 * `POST /dsh-bill/api` is the one carrier. The Connection RPC channel is not
 * registered at all — `rpc.handle` cannot mount for a plugin (it resolves
 * `webServer` through the Connection plugin's own fiber — issue #1) — so a host
 * that offers `connection` must see no call to it and no warning about it.
 * The route must also survive a hot reload without leaking.
 *
 * Run: node tests/carriers.test.js
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const HOME = path.join(os.tmpdir(), 'dsh-bill-carriers-test')
fs.rmSync(HOME, { recursive: true, force: true })
process.env.DSH_HOME = HOME

const { default: plugin } = await import('../lib/index.js')

let failed = 0
function assert(cond, msg) {
  if (cond) console.log('  ok -', msg)
  else { failed++; console.error('  FAIL -', msg) }
}

/**
 * Same cordis stub as rollup.test.js, with a Connection service added.
 *
 * `webServer.register` models the host rather than just recording calls: routes
 * live in one table for the whole host, a duplicate (kind, path) throws, and the
 * returned disposer is the only thing that removes the entry. `registry` can be
 * passed in to share that table between two boots, which is what a hot reload
 * does.
 */
function boot(registry = new Map(), config = {}, extraServices = {}) {
  const effects = []
  const instance = { warnings: [], routes: [], registry, injected: [], handled: [] }
  const services = {
    webServer: {
      register: (route) => {
        const key = `${route.kind} ${route.path}`
        if (registry.has(key)) throw new Error(`webserver: duplicate ${route.kind} route "${route.path}"`)
        registry.set(key, route)
        instance.routes.push(route)
        return () => { registry.delete(key) }
      },
    },
    connection: { rpc: { handle: (...args) => { instance.handled.push(args); return () => {} } } },
    ...extraServices,
  }
  const ctx = {
    ...services,
    effect: (fn, label) => {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push({ label, dispose })
      instance.dispose = dispose
      return dispose
    },
    get: (name) => services[name],
    on: () => {},
    inject: (names, apply) => { instance.injected.push(...names); if (names.every((n) => services[n])) apply(ctx) },
  }
  instance.disposeAll = () => { for (const e of effects) e.dispose() }
  const warn = console.warn
  console.warn = (...args) => instance.warnings.push(args.join(' '))
  try {
    plugin.apply(ctx, config)
  } finally {
    console.warn = warn
  }
  return instance
}

async function ask(handler, body) {
  const req = { on: (e, fn) => { if (e === 'data') fn(JSON.stringify(body)); if (e === 'end') fn() } }
  let out = null
  await handler(req, { writeHead() {}, end(text) { out = JSON.parse(text) } })
  return out
}

console.log('one carrier')
{
  const host = boot()
  const api = host.routes.find((r) => r.path === '/dsh-bill/api')
  assert(api !== undefined, 'POST /dsh-bill/api is registered')
  assert(host.handled.length === 0, 'no RPC channel is asked for, though the host offers connection')
  assert(host.warnings.length === 0, 'nothing is warned about')
  const pong = api && await ask(api.handler, { action: 'ping' })
  assert(pong && pong.ok === true, 'the HTTP route answers')
}

console.log('a hot reload replaces the HTTP route instead of leaking it')
// One shared route table across two boots is exactly what the host does when it
// rebuilds this plugin: the old fiber's disposer runs, then the new generation
// registers again into the same table.
{
  const registry = new Map()
  const first = boot(registry)
  const firstApi = first.routes.find((r) => r.path === '/dsh-bill/api')
  assert(firstApi !== undefined, 'the first generation registers /dsh-bill/api')

  // Disposing owns the route only if the registration was wrapped in an effect.
  // Registered bare, this leaves the entry behind and the reload below throws
  // "duplicate exact route" — the bug this guards.
  first.disposeAll()
  assert(registry.size === 0, `disposing the old generation releases its route (table size ${registry.size})`)

  let second = null
  let threw = null
  try {
    second = boot(registry)
  } catch (error) {
    threw = error
  }
  assert(threw === null, `the reload must not throw${threw ? ': ' + threw.message : ''}`)
  if (second) {
    const secondApi = second.routes.find((r) => r.path === '/dsh-bill/api')
    assert(secondApi !== undefined, 'the new generation registers /dsh-bill/api')
    assert(secondApi !== firstApi, 'the serving handler is the new generation, not the old one')
    assert(registry.size === 1, `the route table holds one /dsh-bill/api, not a leak (size ${registry.size})`)
  }
}

console.log('agentTool: false leaves bill_stats unregistered')
// The tool list is the front of the prompt-cache prefix, so the only cache-safe
// way to keep the schema off requests is to never ask for the registry at all.
{
  const withTool = boot()
  assert(withTool.injected.includes('tools'), 'by default the plugin asks for the tool registry')
  const without = boot(new Map(), { agentTool: false })
  assert(!without.injected.includes('tools'), 'with agentTool: false it never asks for the tool registry')
  assert(without.routes.some((r) => r.path === '/dsh-bill/api'), 'the HTTP carrier is still mounted')
  assert(without.warnings.length === 0, 'nothing is warned about')
}

console.log('projection registrations are effect-owned')
{
  let registrations = 0
  let disposals = 0
  const keys = []
  const host = boot(new Map(), {}, {
    sessionProjections: {
      register: (definition) => {
        registrations++
        keys.push(definition.key)
        return () => { disposals++ }
      },
    },
  })
  assert(registrations === 1 && keys[0] === 'billTurns', 'the plugin registers its billTurns projection')
  host.disposeAll()
  assert(disposals === 1, `disposing the generation releases the projection registration (got ${disposals})`)
}

console.log('account balance uses target ctx.deepseekAuth when present')
{
  const seen = { authorize: null, fetch: [], rejected: 0 }
  const savedFetch = globalThis.fetch
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    seen.fetch.push({ url, headers: init.headers ?? {}, redirect: init.redirect })
    if (url.endsWith('/user/balance')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ balance_infos: [{ currency: 'CNY', total_balance: '12.5', granted_balance: '2.5', topped_up_balance: '10' }] }),
      }
    }
    const body = url.includes('models.dev') ? {} : url.includes('openrouter') ? { data: [] } : { rates: { USD: 1, CNY: 1 } }
    return { ok: true, status: 200, json: async () => body }
  }
  try {
    const host = boot(new Map(), {}, {
      credentials: { resolve: async () => undefined },
      deepseekAuth: {
        async authorize(request, signal) {
          seen.authorize = { request, signalAborted: signal?.aborted === true }
          return {
            kind: 'api-key',
            endpoint: 'https://api.deepseek.com/user/balance',
            headers: { Authorization: 'Bearer sk-test' },
            async reject() { seen.rejected++ },
          }
        },
      },
    })
    const api = host.routes.find((r) => r.path === '/dsh-bill/api')
    const answer = await ask(api.handler, { action: 'balance' })
    assert(seen.authorize?.request?.consumer === 'dsh-bill', 'the balance request names the plugin as consumer')
    assert(seen.authorize?.request?.destination?.path === '/user/balance', 'the balance endpoint is requested through ctx.deepseekAuth')
    assert(seen.authorize?.request?.accepts?.includes('api-key') && !seen.authorize?.request?.accepts?.includes('account'),
      'the API balance endpoint asks only for the API key credential')
    const call = seen.fetch.find((entry) => entry.url.endsWith('/user/balance'))
    assert(call?.headers?.Authorization === 'Bearer sk-test', 'the authorization headers are sent unchanged')
    assert(call?.redirect === 'error', 'a redirect is refused for an authenticated request')
    assert(answer.balance?.ok === true && answer.balance.total === 12.5 && answer.balance.granted === 2.5,
      'the balance payload is parsed')

    // A 401 invalidates that exact credential through the authorization.
    const host401 = boot(new Map(), {}, {
      deepseekAuth: {
        async authorize() {
          return {
            kind: 'api-key',
            endpoint: 'https://api.deepseek.com/user/balance',
            headers: { Authorization: 'Bearer sk-bad' },
            async reject() { seen.rejected++ },
          }
        },
      },
    })
    const api401 = host401.routes.find((r) => r.path === '/dsh-bill/api')
    const first = globalThis.fetch
    globalThis.fetch = async (input) => String(input).endsWith('/user/balance')
      ? { ok: false, status: 401, json: async () => ({}) }
      : first(input)
    const rejected = await ask(api401.handler, { action: 'balance' })
    globalThis.fetch = first
    assert(seen.rejected === 1, 'a 401 asks ctx.deepseekAuth to reject the credential')
    assert(rejected.balance?.ok === false && rejected.balance?.status === 401, 'the rejected balance query reports its status')
  } finally {
    globalThis.fetch = savedFetch
  }
}

console.log('legacy balance fallback without ctx.deepseekAuth')
{
  const savedFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith('/user/balance')) {
      seen.push({ url, authorization: init.headers?.Authorization })
      return { ok: true, status: 200, json: async () => ({ balance_infos: [{ currency: 'USD', total_balance: '3', granted_balance: '1', topped_up_balance: '2' }] }) }
    }
    const body = url.includes('models.dev') ? {} : url.includes('openrouter') ? { data: [] } : { rates: { USD: 1 } }
    return { ok: true, status: 200, json: async () => body }
  }
  try {
    const host = boot(new Map(), {}, {
      settings: { get: (ns) => ns === 'llm-deepseek' ? { apiKeyEnv: 'CUSTOM_DEEPSEEK_KEY', baseURL: 'https://custom.example/v1/' } : undefined },
      credentials: { resolve: async (ref) => ref === 'CUSTOM_DEEPSEEK_KEY' ? { value: 'sk-legacy' } : undefined },
    })
    const api = host.routes.find((r) => r.path === '/dsh-bill/api')
    const answer = await ask(api.handler, { action: 'balance' })
    assert(seen[0]?.url === 'https://custom.example/v1/user/balance', 'the old settings namespace still supplies a custom endpoint')
    assert(seen[0]?.authorization === 'Bearer sk-legacy', 'the old credential reference still supplies the key')
    assert(answer.balance?.ok === true && answer.balance.currency === 'USD', 'the legacy payload parses')
  } finally {
    globalThis.fetch = savedFetch
  }
}

console.log(failed === 0 ? '\nALL PASSED' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
