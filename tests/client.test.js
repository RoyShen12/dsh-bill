/**
 * Smoke tests for the browser half.
 *
 * `node --check` only parses; it happily accepts a module body that throws the
 * moment it runs. These tests EVALUATE the module against a stub React and
 * assert the two dictionaries stay in step, which is how a half-finished
 * find-and-replace gets caught here instead of in the settings panel.
 *
 * Run: node tests/client.test.js
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const clientPath = join(here, '..', 'lib', 'client.js')

let failed = 0
function assert(cond, msg) {
  if (cond) console.log('  ok -', msg)
  else { failed++; console.error('  FAIL -', msg) }
}

console.log('module evaluates')
let exported = null
const react = { sets: [], runEffect: () => {} }
// A DOM stub with a real `head`, so the stylesheet injection runs here rather
// than being skipped: the sheet carries every hover, focus and disabled state
// in the plugin, and a module that silently declined to append it would look
// identical to one that appended it correctly.
//
// `querySelector` answers from `appended` rather than always returning null, so
// the module's own "is it already there?" guard is the thing under test — a
// stub that always says "not present" would pass whether the guard existed or
// not, and a second evaluation (hot reload) is exactly when it matters.
const appended = []
globalThis.document = {
  querySelector: (sel) => {
    const key = /data-plugin-css="([^"]+)"/.exec(sel)?.[1]
    return appended.find((node) => node.dataset.pluginCss === key) ?? null
  },
  createElement: () => ({ dataset: {}, textContent: '' }),
  head: { appendChild: (node) => appended.push(node) },
}
globalThis.window = {
  __ModuleLoader__: {
    load: (mod) => {
      exported = mod.factory(() => ({
        createElement: (...args) => react.createElement ? react.createElement(...args) : null,
        // Initialisers run and setters are recorded, so a component can be
        // called as a plain function below and its effects observed. Effects
        // go through `react.runEffect`, inert until a test wants them.
        useState: (init) => react.useState ? react.useState(init) : [typeof init === 'function' ? init() : init, (v) => react.sets.push(v)],
        useEffect: (fn, deps) => react.runEffect(fn, deps),
        useLayoutEffect: (fn, deps) => react.runEffect(fn, deps),
        useRef: (init) => ({ current: init }),
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
      }))
    },
  },
}
// A bare Windows path ('E:\...') is not a URL the ESM loader accepts.
await import(pathToFileURL(clientPath).href)
assert(exported !== null, 'the module loader factory ran')
assert(typeof exported.apply === 'function', 'exports apply()')
assert(Array.isArray(exported.inject) && exported.inject.includes('slots'), 'injects the slots service')
// `locale` must be a DECLARED dependency, not an optional `ctx.get()` lookup.
// Reading it without declaring it made the language a race between two halves
// of the client bundle: lose it and `translate` stays on `fallbackT` (the
// Chinese dictionary) while `localized()` omits `locale: NS`, so the tab, the
// settings nav, the dock and the turn rows all render Chinese under an English
// UI. Declaring it parks this half until the language service exists.
//
// `layout` is read the same way and deliberately stays undeclared: it has
// an acceptable degraded path (it is only touched at click time), whereas a missing
// locale has no correct fallback — Chinese is not a fallback for English.
assert(exported.inject.includes('locale'), 'injects the locale service (the dictionaries are not optional)')

console.log('slot registrations')
// Running apply() against a stub slot registry proves the seats this half
// claims — a typo in a slot key never renders and never errors, so the only
// place it can be caught is here.
const registered = []
const seats = []
exported.apply({
  get: (name) => (name === 'slots'
    ? {
        inject: (key, effect) => { seats.push(key); effect() },
        register: (options) => { registered.push(options); return () => {} },
      }
    : undefined),
  effect: () => {},
})
const seatOf = (name) => registered.find((o) => o.name === name)
for (const key of [
  'conversation.composer.dock',
  'conversation.chat.turnTail',
  'conversation.view',
  'settings.section',
  'sidebar.footer.action',
  'sidebar.session.row.hover',
  'sidebar.panellist',
  'main',
]) {
  assert(seatOf(key) !== undefined, 'registers into ' + key)
  assert(seats.includes(key), 'waits for ' + key + ' to be declared before registering')
}
// A chain seat without a selector never elects, and the framework has no
// default: the entry would silently never render.
assert(typeof seatOf('conversation.chat.turnTail')?.select === 'function',
  'the turn-tail entry carries the mandatory chain selector')
// The selector must be pure over the owner props and must decline an open
// turn, which has no final usage to report yet.
const select = seatOf('conversation.chat.turnTail').select
assert(select({ turn: { turn: 3, status: 'closed' }, seq: 9 })?.turn === 3, 'a closed turn elects, carrying its number')
assert(select({ turn: { turn: 3, status: 'open' }, seq: 9 }) === null, 'an open turn declines')
assert(select({}) === null, 'a missing turn declines rather than throwing')
// DSH 0.1.7 re-declared the turn tail as a LIST: `id` required, `select`
// rejected. Registering the chain shape there throws and fails the whole
// client bundle, so the shape must follow the declared spec.
{
  const listed = []
  exported.apply({
    get: (name) => (name === 'slots'
      ? {
          inject: (key, effect) => effect(),
          register: (options) => { listed.push(options); return () => {} },
          spec: () => ({ kind: 'list' }),
        }
      : undefined),
    effect: () => {},
  })
  const tail = listed.find((o) => o.name === 'conversation.chat.turnTail')
  assert(typeof tail?.id === 'string' && tail.id.length > 0, 'a list-kind turn tail registers with an id')
  assert(tail?.select === undefined, 'a list-kind turn tail carries no chain selector')
}
// List seats need a stable id; two entries sharing one id at the same priority
// is a registration error, not a shadowing.
for (const key of ['conversation.view', 'settings.section', 'sidebar.footer.action', 'conversation.composer.dock', 'sidebar.session.row.hover', 'sidebar.panellist']) {
  assert(typeof seatOf(key).id === 'string' && seatOf(key).id.length > 0, key + ' declares an id')
}
// The global panel is a keyed main entry, addressed by the icon's id.
assert(seatOf('main')?.key === 'bill' && seatOf('sidebar.panellist')?.id === 'bill', 'the global panel and its sidebar icon share the id bill')
// Labels are thunks so a language switch re-reads them without re-registering.
assert(typeof seatOf('conversation.view').label === 'function', 'the view tab label is a thunk')
assert(typeof seatOf('settings.section').label === 'function', 'the settings nav label is a thunk')

console.log('host transport')
// Every request is a POST to /dsh-bill/api. A `connection.rpc` handed to the
// client is ignored: the host cannot mount a plugin channel (`rpc.handle`
// resolves `webServer` through the Connection plugin's own fiber — issue #1),
// so trying it first only ever cost a dead round-trip per page. The transport
// is module-private, so it is driven the way the page drives it — through the
// components' effects.
const calls = []
const payloads = []
const rpc = {
  call: (channel, endpoint) => {
    calls.push('rpc:' + endpoint)
    return Promise.resolve({ ok: true, value: { via: 'rpc' } })
  },
}
// What the host answers to one action; swapped by the sections below.
let answer = () => Promise.resolve({ via: 'http' })
let httpUp = true
globalThis.fetch = (url, init) => {
  const payload = JSON.parse(init.body)
  calls.push('http:' + payload.action)
  payloads.push(payload)
  if (url !== '/dsh-bill/api' || init.method !== 'POST') return Promise.reject(new Error('unexpected request ' + init.method + ' ' + url))
  if (!httpUp) return Promise.reject(new TypeError('Failed to fetch'))
  return answer(payload).then((json) => ({ json: () => Promise.resolve(json) }))
}
// apply() is handed a channel anyway, the same shape as a host whose client
// carries `connection.rpc`, to prove it is left alone.
const components = {}
function applyWithChannel() {
  exported.apply({
    get: (name) => {
      if (name === 'slots') {
        return {
          inject: (key, effect) => effect(),
          register: (options, component) => { components[options.name] = component; return () => {} },
        }
      }
      if (name === 'connection') return { rpc }
      return undefined
    },
    effect: () => {},
  })
}
// Render the dock once: effects run, the calls settle, then the effects are
// torn down (which also clears the slow poll timer). Returns the settled
// states the component set.
async function renderDock() {
  const cleanups = []
  react.runEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  react.sets = []
  components['conversation.composer.dock']({ sessionId: 's1' })
  await new Promise((r) => setTimeout(r, 0))
  cleanups.forEach((c) => c())
  react.runEffect = () => {}
  return react.sets
}
const answered = (sets) => sets.find((s) => s && s.loading === false)

applyWithChannel()
let sets = await renderDock()
assert(calls.includes('http:session-cost'), 'the request goes to POST /dsh-bill/api')
assert(!calls.some((c) => c.startsWith('rpc:')), 'the connection channel is never tried')
assert(answered(sets)?.data?.via === 'http', 'the HTTP answer is the one shown')

calls.length = 0
httpUp = false
sets = await renderDock()
assert(/Failed to fetch/.test(answered(sets)?.error ?? ''), 'a host that is down surfaces as an error')
httpUp = true

console.log('session turns share a visible-session feed')
{
  const held = []
  const turnCalls = () => payloads.filter((p) => p.action === 'session-turns')
  answer = (payload) => payload.action === 'session-turns'
    ? new Promise((resolve) => held.push(resolve)) : Promise.resolve({})
  calls.length = 0
  payloads.length = 0
  applyWithChannel()
  const cleanups = []
  react.runEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  react.sets = []
  components['conversation.composer.dock']({ sessionId: 'shared' })
  components['conversation.chat.turnTail']({ sessionId: 'shared', turn: { turn: 1, status: 'closed' } })
  components['conversation.chat.turnTail']({ sessionId: 'shared', turn: { turn: 2, status: 'closed' } })
  await new Promise((r) => setTimeout(r, 0))
  assert(turnCalls().length === 1 && turnCalls()[0].sessionId === 'shared', 'dock and multiple turn tails share one session request')
  held.shift()({ turns: [{ turn: 1, usd: 1 }], calls: 1, totalUsd: 1, pending: false })
  await new Promise((r) => setTimeout(r, 0))
  assert(react.sets.filter((v) => v?.sessionId === 'shared' && v.answer?.totalUsd === 1).length === 3,
    'the settled snapshot reaches all three subscribers')
  cleanups.forEach((c) => c())
  react.runEffect = () => {}
  assert(turnCalls().length === 1, 'last unsubscribe stops the shared loop')
}

console.log('session hover card')
// The hover card mounts one entry per open card, so it must ask for that one
// session's fold — not the overview, which also totals every session.
calls.length = 0
payloads.length = 0
applyWithChannel()
{
  const cleanups = []
  react.runEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  components['sidebar.session.row.hover']({ sessionId: 's9' })
  await new Promise((r) => setTimeout(r, 0))
  cleanups.forEach((c) => c())
  react.runEffect = () => {}
}
assert(calls.length === 1 && calls[0] === 'http:session-cost', 'the hover card makes one session-cost call (got ' + calls.join(', ') + ')')
assert(payloads[0]?.sessionId === 's9', 'the call is scoped to the hovered session')

/** Hold every `periods` request in `held` until a test answers it. */
function holdPeriods(held) {
  answer = (payload) => (payload.action !== 'periods'
    ? Promise.resolve({})
    : new Promise((resolve) => held.push(resolve)))
}

console.log('account-wide spend, long-polled')
// Every surface showing today / month / all time shares one loop per window,
// and the loop hands back the rev it holds so the host can sit on the request
// until spend moves. Driven through the sidebar line, mounted twice.
{
  const held = []
  const periodCalls = () => payloads.filter((p) => p && p.action === 'periods')
  holdPeriods(held)
  calls.length = 0
  payloads.length = 0
  applyWithChannel()
  const cleanups = []
  react.runEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  react.sets = []
  components['sidebar.footer.action']({})
  components['sidebar.footer.action']({})
  await new Promise((r) => setTimeout(r, 0))
  assert(periodCalls().length === 1, 'two surfaces share one request (got ' + periodCalls().length + ')')
  assert(periodCalls()[0].sinceRev === undefined, 'the first asks for the figures as they stand')

  held.shift()({ rev: 'r1', periods: { day: 1, month: 1, all: 1 }, fx: { USD: 1 } })
  await new Promise((r) => setTimeout(r, 0))
  assert(react.sets.some((v) => v && v.data && v.data.periods && v.data.periods.day === 1), 'the answer reaches the surfaces')
  assert(periodCalls().length === 2, 'the next request goes out at once')
  assert(periodCalls()[1].sinceRev === 'r1' && periodCalls()[1].waitMs === 25000, 'carrying the rev it holds, to be held until spend moves')

  const before = react.sets.length
  held.shift()({ rev: 'r1', periods: { day: 1, month: 1, all: 1 }, fx: { USD: 1 } })
  await new Promise((r) => setTimeout(r, 0))
  assert(react.sets.length === before, 'a wait that ran out with nothing new re-renders nothing')

  held.shift()({ rev: 'r2', periods: { day: 2, month: 2, all: 2 }, fx: { USD: 1 } })
  await new Promise((r) => setTimeout(r, 0))
  assert(react.sets.some((v) => v && v.data && v.data.periods && v.data.periods.day === 2), 'moved spend is shown')
  assert(periodCalls().at(-1).sinceRev === 'r2', 'and the loop follows the new rev')

  console.log('an older host, without a rev')
  held.shift()({ periods: { day: 3, month: 3, all: 3 }, fx: { USD: 1 } })
  await new Promise((r) => setTimeout(r, 50))
  const afterOld = periodCalls().length
  assert(held.length === 0, 'is not asked again at once: no rev means the three-second cadence, not a spin')

  cleanups.forEach((c) => c())
  react.runEffect = () => {}
  await new Promise((r) => setTimeout(r, 0))
  assert(periodCalls().length === afterOld, 'once nothing shows the figures, the loop stops')
}

console.log('a page opened in the background')
// The loop waits while the window is hidden, but not for its first answer: a
// tab opened behind another must not be blank the moment it is shown. A
// fresh evaluation of the module, so the feed starts from nothing.
{
  const held = []
  const periodCalls = () => payloads.filter((p) => p && p.action === 'periods')
  holdPeriods(held)
  globalThis.document.hidden = true
  await import(pathToFileURL(clientPath).href + '?hidden')
  calls.length = 0
  payloads.length = 0
  applyWithChannel()
  const cleanups = []
  react.runEffect = (fn) => { const c = fn(); if (typeof c === 'function') cleanups.push(c) }
  react.sets = []
  components['sidebar.footer.action']({})
  await new Promise((r) => setTimeout(r, 0))
  assert(periodCalls().length === 1, 'the first answer is still fetched while hidden')
  held.shift()({ rev: 'h1', periods: { day: 1, month: 1, all: 1 }, fx: { USD: 1 } })
  await new Promise((r) => setTimeout(r, 0))
  assert(react.sets.some((v) => v && v.data && v.data.periods && v.data.periods.day === 1), 'and shown')
  assert(periodCalls().length === 1, 'but the long poll waits until the window is seen')
  cleanups.forEach((c) => c())
  react.runEffect = () => {}
  delete globalThis.document.hidden
}
console.log('session switching and snapshot restoration')
{
  // Retain hook state across renders and defer effects until after rendering,
  // as React does when an existing seat receives a different session id.
  function hookHarness(component) {
    const states = []
    const effects = []
    let stateIndex = 0
    let effectIndex = 0
    let pending = []
    return {
      render(props) {
        stateIndex = 0
        effectIndex = 0
        pending = []
        react.useState = (init) => {
          const i = stateIndex++
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
          return [states[i], (value) => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
        }
        react.runEffect = (fn, deps) => {
          const i = effectIndex++
          const old = effects[i]
          if (!old || !deps || !old.deps || deps.length !== old.deps.length || deps.some((v, j) => v !== old.deps[j])) {
            pending.push(() => {
              if (old?.cleanup) old.cleanup()
              effects[i] = { deps, cleanup: fn() }
            })
          }
        }
        const result = component(props)
        pending.forEach((run) => run())
        return result
      },
      close() { effects.forEach((e) => { if (typeof e?.cleanup === 'function') e.cleanup() }) },
    }
  }
  const text = (node) => node == null ? '' : Array.isArray(node) ? node.map(text).join('') : typeof node === 'object'
    ? (node.children || []).map(text).join('') : String(node)
  const findNode = (node, predicate) => {
    if (!node || typeof node !== 'object') return null
    if (!Array.isArray(node) && predicate(node)) return node
    for (const child of Array.isArray(node) ? node : node.children || []) {
      const found = findNode(child, predicate)
      if (found) return found
    }
    return null
  }
  react.createElement = (type, props, ...children) => ({ type, props, children: children.flat() })
  const held = []
  answer = (payload) => new Promise((resolve, reject) => held.push({ payload, resolve, reject }))
  const settle = async (action, id, result) => {
    const i = held.findIndex((entry) => entry.payload.action === action && entry.payload.sessionId === id)
    if (i < 0) throw new Error('missing ' + action + ' for ' + id)
    held.splice(i, 1)[0].resolve(result)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  applyWithChannel()
  const hover = hookHarness(components['sidebar.session.row.hover'])
  hover.render({ sessionId: 'old' })
  await settle('session-cost', 'old', { totalUsd: 2, calls: 1, priced: true })
  assert(hover.render({ sessionId: 'old' }) !== null, 'hover renders its settled session')
  assert(hover.render({ sessionId: 'new' }) === null, 'hover does not show the previous session during a switch')
  await settle('session-cost', 'new', { totalUsd: 3, calls: 1, priced: true })
  assert(hover.render({ sessionId: 'new' }) !== null, 'hover renders the new session after it arrives')
  hover.close()

  const Dashboard = components['conversation.view']({}).children[0].type
  const dashboard = hookHarness(Dashboard)
  const reportProps = (id) => ({ scope: 'session', sessionId: id, t: (key) => key })
  dashboard.render(reportProps('report-old'))
  await settle('dashboard', 'report-old', { calls: 0 })
  const emptyReport = dashboard.render(reportProps('report-old'))
  assert(text(emptyReport).includes('state.empty'), 'report displays the completed empty answer')
  findNode(emptyReport, (node) => node.props?.label === 'range.label').props.onSelect('7d')
  const changingRange = text(dashboard.render(reportProps('report-old')))
  assert(changingRange.includes('state.loading') && !changingRange.includes('state.empty'), 'range change shows loading instead of the previous empty answer')
  const switchingReport = text(dashboard.render(reportProps('report-new')))
  assert(switchingReport.includes('state.loading') && !switchingReport.includes('state.empty'), 'report shows loading, not the previous session empty state')
  await settle('dashboard', 'report-new', { calls: 0, incomplete: true })
  const incompleteEmpty = text(dashboard.render(reportProps('report-new')))
  assert(incompleteEmpty.includes('state.incomplete') && !incompleteEmpty.includes('state.empty'), 'missing logs are reported instead of an empty answer')
  dashboard.render(reportProps('report-partial'))
  await settle('dashboard', 'report-partial', { calls: 1, totalUsd: 1, incomplete: true })
  assert(text(dashboard.render(reportProps('report-partial'))).includes('state.incomplete'), 'partial totals carry a missing-log warning')
  dashboard.close()
  const failedReport = hookHarness(Dashboard)
  failedReport.render(reportProps('report-error'))
  const failedIndex = held.findIndex((entry) => entry.payload.action === 'dashboard' && entry.payload.sessionId === 'report-error')
  held.splice(failedIndex, 1)[0].reject(new Error('temporary'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const errorReport = failedReport.render(reportProps('report-error'))
  assert(text(errorReport).includes('state.loadFailed'), 'report displays its current range error')
  findNode(errorReport, (node) => node.props?.label === 'range.label').props.onSelect('7d')
  const changingError = text(failedReport.render(reportProps('report-error')))
  assert(changingError.includes('state.loading') && !changingError.includes('state.loadFailed'), 'range change shows loading instead of the previous error')
  failedReport.close()

  document.addEventListener = () => {}
  document.removeEventListener = () => {}
  const partialDock = hookHarness(components['conversation.composer.dock'])
  const partialProjection = { totalUsd: 129.08, calls: 3, turns: [], pending: true, inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 0 }
  const partialProps = { sessionId: 'partial-dock', t: (key) => key, useProjection: (key, select) => key === 'billTurns' ? select(partialProjection) : null }
  partialDock.render(partialProps)
  await settle('session-turns', 'partial-dock', { ...partialProjection, fx: { USD: 1, CNY: 1 } })
  const closedPartial = partialDock.render(partialProps)
  const partialButton = findNode(closedPartial, (node) => node.type === 'button')
  assert(text(partialButton) === '—', 'before the split arrives a USD-equivalent projection cannot masquerade as dollar-only spend')
  assert(partialButton.props['aria-label'].includes('cost.pending'), 'pending headline announces its status')
  partialButton.props.onClick()
  const loadingPartial = partialDock.render(partialProps)
  assert(text(loadingPartial).includes('dock.loading'), 'open panel visibly explains that details are loading')
  assert(text(loadingPartial).includes('dock.ownCalls') && text(loadingPartial).includes('dock.ownCache'), 'open panel shows available own-session details while loading')
  await settle('session-cost', 'partial-dock', { totalUsd: 129.08, calls: 3, priced: false, subagents: { sessions: 2, totalUsd: 5, calls: 1, priced: false } })
  const loadedPartial = partialDock.render(partialProps)
  const subLabel = findNode(loadedPartial, (node) => node.type === 'dt' && text(node).includes('dock.subagents'))
  const detailList = findNode(loadedPartial, (node) => node.type === 'dl')
  const detailRows = detailList ? detailList.children.flat(Infinity) : []
  const subValue = text(detailRows[detailRows.indexOf(subLabel) + 1])
  assert(subLabel && /\d/.test(subValue) && !subValue.includes('?'), 'incomplete delegate details retain their known amount')
  assert(text(subLabel) === 'dock.subagents', 'delegate subtotal does not carry a pending badge')
  assert(!text(loadedPartial).includes('dock.loading'), 'loading message clears after details arrive')
  partialDock.close()

  // The projection can omit priced legacy calls and have fewer samples than
  // the detail fold. The open panel must use one coherent accounting snapshot.
  const coherentDock = hookHarness(components['conversation.composer.dock'])
  const coherentProjection = { totalUsd: 40, calls: 1, turns: [], pending: true, settled: { turn: 1, step: 1 } }
  const coherentProps = { sessionId: 'coherent-dock', t: (key) => key, useProjection: (key, select) =>
    key === 'billTurns' ? select(coherentProjection) : null }
  let coherent = coherentDock.render(coherentProps)
  assert(held.filter((entry) => entry.payload.action === 'session-cost' && entry.payload.sessionId === 'coherent-dock').length === 1, 'closed pill requests one complete fold')
  assert(!held.some((entry) => entry.payload.action === 'session-subagents' && entry.payload.sessionId === 'coherent-dock'), 'closed pill does not duplicate delegated recovery')
  const coherentButton = findNode(coherent, (node) => node.type === 'button')
  coherentButton.props.onClick()
  coherentDock.render(coherentProps)
  await settle('session-cost', 'coherent-dock', {
    totalUsd: 55, calls: 2, priced: false, fx: { USD: 1, CNY: 1 },
    byModel: [
      { provider: 'magpie', model: 'group/flash', displayName: 'Legacy Estimate', usd: 50, calls: 1, priced: false },
      { provider: 'magpie', model: 'group/flash', actualProvider: 'provider', actualModel: 'actual-flash', usd: 5, calls: 1, priced: true },
    ],
    subagents: { sessions: 1, totalUsd: 5, calls: 1, priced: true, byModel: [{ provider: 'p', model: 'child', usd: 5, calls: 1, priced: true }] },
  })
  coherent = coherentDock.render(coherentProps)
  const coherentHeadline = findNode(coherent, (node) => node.type === 'button')
  assert(text(coherentHeadline).includes('60.00') && !text(coherentHeadline).includes('?'), 'panel headline uses the same detail total as its model rows')
  assert(!text(coherentHeadline).includes('67.00'), 'a host without a live estimate shows only the detail fold')
  assert(text(coherent).includes('50.00') && text(coherent).includes('5.00'), 'panel still shows model amounts')
  const actualLabel = findNode(coherent, (node) => node.type === 'dt' && node.props?.title === 'group/flash → provider/actual-flash')
  assert(actualLabel && text(actualLabel) === 'actual-flash', 'resolved route displays only the actual model')
  const legacyLabel = findNode(coherent, (node) => node.type === 'dt' && node.props?.title === 'group/flash')
  assert(legacyLabel && text(legacyLabel) === 'cost.legacyEstimate', 'unresolved route with retained cost gets one historical estimate label')
  assert(text(coherent).indexOf('cost.pending') === -1, 'historical estimate does not add duplicate pending messages')
  coherentHeadline.props.onClick()
  const coherentClosed = coherentDock.render(coherentProps)
  assert(text(findNode(coherentClosed, (node) => node.type === 'button')).includes('60.00'), 'closing the panel keeps the same complete fold in the pill')
  assert(!held.some((entry) => entry.payload.action === 'session-cost' && entry.payload.sessionId === 'coherent-dock'), 'closing the panel does not start a duplicate full fold')
  const switchedCoherent = coherentDock.render({ ...coherentProps, sessionId: 'coherent-other' })
  assert(!text(switchedCoherent).includes('60.00'), 'switching sessions cannot reuse the previous detailed headline')
  coherentDock.close()

  // The same model, even with a CNY rate card, may be billed by a USD reseller.
  const mixedDock = hookHarness(components['conversation.composer.dock'])
  const mixedProps = { sessionId: 'mixed', t: (key) => key }
  const flash = { model: 'deepseek-flash', base: { currency: 'CNY' }, calls: 1, priced: true }
  mixedDock.render(mixedProps)
  await settle('session-cost', 'mixed', {
    totalUsd: 3, calls: 2, priced: true, fx: { USD: 1, CNY: 7 },
    byModel: [{ ...flash, provider: 'deepseek', usd: 1, offPeakUsd: 1 }, { ...flash, provider: 'openrouter', usd: 2 }],
    subagents: { sessions: 1, totalUsd: 1, calls: 1, priced: true, byModel: [
      { ...flash, provider: 'magpie', model: 'deepseek/deepseek-flash', displayName: flash.model, usd: 1 },
    ] },
    live: { turn: 1, step: 0, provider: 'magpie-responses', model: 'vercel/deepseek/deepseek-flash', usd: 1 },
  })
  const mixedPill = findNode(mixedDock.render(mixedProps), (node) => node.type === 'button')
  assert(text(mixedPill) === '3.00$ + 14.00¥', 'USD first, with only the domestic portion converted, including delegates and live spend')
  mixedPill.props.onClick()
  const mixedPanel = text(mixedDock.render(mixedProps))
  assert(mixedPanel.includes('dock.avg0.6667$ + 4.67¥'), 'each settled share is divided by the same total call count, excluding live estimates')
  assert(mixedPanel.includes('deepseek-flash2.00$ + 14.00¥') && mixedPanel.includes('dock.offPeak7.00¥'), 'same-name models retain each currency and the correct peak split')
  mixedDock.close()

  // The live estimate arrives on the host poll (DSH 0.3 has no durable chunk
  // events to push it through a session projection). The detail response owns the
  // current fold, so its `live` is added unless the projection's settled
  // watermark already covers that attempt.
  const liveDock = hookHarness(components['conversation.composer.dock'])
  const liveProjection = { totalUsd: 1, calls: 1, turns: [], pending: false, settled: { turn: 0, step: 0 } }
  const liveProps = { sessionId: 'live-dock', t: (key) => key, useProjection: (key, select) => key === 'billTurns' ? select(liveProjection) : null }
  liveDock.render(liveProps)
  await settle('session-cost', 'live-dock', {
    totalUsd: 1, calls: 1, priced: true, fx: { USD: 1, CNY: 1 },
    byModel: [{ provider: 'deepseek', model: 'deepseek-flash', calls: 1, usd: 1 }],
    live: { turn: 1, step: 0, outputTokens: 16, usd: 2, provider: 'volcengine' },
  })
  const liveHeadline = findNode(liveDock.render(liveProps), (node) => node.type === 'button')
  assert(text(liveHeadline) === '3.00¥', 'domestic live and settled costs share a single CNY figure')
  const liveDockSame = hookHarness(components['conversation.composer.dock'])
  const sameProjection = { totalUsd: 1, calls: 1, turns: [], pending: false, settled: { turn: 1, step: 1 } }
  const sameProps = { sessionId: 'live-dock-same', t: (key) => key, useProjection: (key, select) => key === 'billTurns' ? select(sameProjection) : null }
  liveDockSame.render(sameProps)
  await settle('session-cost', 'live-dock-same', {
    totalUsd: 1, calls: 1, priced: true, fx: { USD: 1, CNY: 1 },
    live: { turn: 1, step: 1, outputTokens: 16, usd: 2 },
  })
  const sameHeadline = findNode(liveDockSame.render(sameProps), (node) => node.type === 'button')
  assert(text(sameHeadline).includes('1.00') && !text(sameHeadline).includes('3.00'),
    'a live estimate covered by the settled watermark is not added again')
  liveDock.close()
  liveDockSame.close()

  // The session-turns feed can carry the estimate before the detail fold
  // arrives; seeing it must also restart the detail poll while the estimate is
  // moving without a spend revision.
  const feedDock = hookHarness(components['conversation.composer.dock'])
  const feedProjection = { totalUsd: 1, calls: 1, turns: [], pending: false, settled: { turn: 0, step: 0 } }
  const feedProps = { sessionId: 'live-feed', t: (key) => key, useProjection: (key, select) => key === 'billTurns' ? select(feedProjection) : null }
  feedDock.render(feedProps)
  await settle('session-turns', 'live-feed', {
    turns: [], totalUsd: 1, calls: 1, pending: false, fx: { USD: 1, CNY: 1 },
    settled: { turn: 0, step: 0 }, live: { turn: 1, step: 0, outputTokens: 16, usd: 2 },
  })
  const feedHeadline = findNode(feedDock.render(feedProps), (node) => node.type === 'button')
  assert(text(feedHeadline) === '—', 'live updates cannot assign a currency to an unsplit earlier bill')
  assert(held.filter((entry) => entry.payload.action === 'session-cost' && entry.payload.sessionId === 'live-feed').length >= 2,
    'an open live estimate keeps the detail poll refreshing')
  feedDock.close()
  delete document.addEventListener
  delete document.removeEventListener

  // Expanding routing groups reveals each group's actual provider/model IDs.
  document.addEventListener = () => {}
  document.removeEventListener = () => {}
  const groupDock = hookHarness(components['conversation.composer.dock'])
  const groupProps = { sessionId: 'group-dock', t: (key) => key }
  groupDock.render(groupProps)
  await settle('session-cost', 'group-dock', {
    totalUsd: 6, calls: 2, priced: true, fx: { USD: 1, CNY: 1 },
    byModel: [
      { provider: 'magpie', model: 'group/deepseek-flash', actualProvider: 'workbuddy', actualModel: 'deepseek-v4.1-flash', usd: 9, calls: 2, priced: true },
      { provider: 'direct', model: 'gpt-6', usd: 1, calls: 1, priced: true },
    ],
    directModels: [
      { provider: 'direct', model: 'gpt-6', usd: 1, calls: 1, priced: true },
    ],
    groupRoutes: [
      {
        model: 'group/deepseek-flash', usd: 5, calls: 1, priced: true,
        targets: [
          { actualProvider: 'workbuddy', actualModel: 'deepseek-v4.1-flash', usd: 5, calls: 1, priced: true },
        ],
      },
    ],
    subagents: {
      sessions: 2, totalUsd: 4, calls: 1, priced: true,
      byModel: [
        { provider: 'magpie', model: 'group/deepseek-flash', actualProvider: 'volcengine-ark-agentplan-dx', actualModel: 'deepseek-v4.1-flash', usd: 4, calls: 1, priced: true },
      ],
      directModels: [],
      groupRoutes: [
        {
          model: 'group/deepseek-flash', usd: 4, calls: 1, priced: true,
          targets: [
            { actualProvider: 'volcengine-ark-agentplan-dx', actualModel: 'deepseek-v4.1-flash', usd: 4, calls: 1, priced: true },
          ],
        },
      ],
    },
  })
  const groupPill = findNode(groupDock.render(groupProps), (node) => node.type === 'button')
  assert(text(groupPill) === '1.00$ + 9.00¥', 'actual targets replace the merged group row, without counting delegates twice')
  groupPill.props.onClick()
  let groupRendered = groupDock.render(groupProps)
  const expandBtn = findNode(groupRendered, (node) => node.type === 'button' && text(node) === 'groups.expand')
  assert(expandBtn !== null, 'dock panel offers an expand routing groups button when group/* calls exist')
  assert(!text(groupRendered).includes('volcengine-ark-agentplan-dx/deepseek-v4.1-flash'), 'collapsed dock hides provider-level routing group targets')
  expandBtn.props.onClick()
  groupRendered = groupDock.render(groupProps)
  const expandedPanel = findNode(groupRendered, (node) => node.props?.className === 'dshbill-panel')
  assert(expandedPanel?.props['data-expanded'] === 'true', 'expanded dock panel widens via data-expanded')
  const collapseBtn = findNode(groupRendered, (node) => node.type === 'button' && text(node) === 'groups.collapse')
  assert(collapseBtn !== null && collapseBtn.props['aria-pressed'] === true, 'clicking expand switches the button to collapse')
  assert(text(groupRendered).includes('group/deepseek-flash'), 'expanded dock displays the routing group name')
  assert(text(groupRendered).includes('workbuddy/deepseek-v4.1-flash') && text(groupRendered).includes('volcengine-ark-agentplan-dx/deepseek-v4.1-flash'),
    'expanded dock displays every routed provider/model ID')
  assert(text(groupRendered).includes('gpt-6'), 'expanded dock preserves non-group direct models')
  collapseBtn.props.onClick()
  groupRendered = groupDock.render(groupProps)
  const collapsedPanel = findNode(groupRendered, (node) => node.props?.className === 'dshbill-panel')
  assert(collapsedPanel?.props['data-expanded'] === undefined, 'collapsing clears data-expanded')
  assert(!text(groupRendered).includes('volcengine-ark-agentplan-dx/deepseek-v4.1-flash'), 'collapsing restores the merged model list')
  groupDock.close()

  const groupDash = hookHarness(Dashboard)
  const dashProps = { scope: 'session', sessionId: 'group-dash', t: (key) => key }
  groupDash.render(dashProps)
  await settle('dashboard', 'group-dash', {
    calls: 2, totalUsd: 9, priced: true, fx: { USD: 1, CNY: 1 },
    byModel: [{ provider: 'magpie', model: 'group/deepseek-flash', actualProvider: 'workbuddy', actualModel: 'deepseek-v4.1-flash', usd: 9, calls: 2, inputTokens: 20, outputTokens: 10, priced: true }],
    directModels: [],
    groupRoutes: [{
      model: 'group/deepseek-flash', usd: 9, calls: 2, inputTokens: 20, outputTokens: 10, priced: true,
      targets: [
        { actualProvider: 'workbuddy', actualModel: 'deepseek-v4.1-flash', usd: 5, calls: 1, inputTokens: 10, outputTokens: 5, priced: true },
        { actualProvider: 'volcengine-ark-agentplan-dx', actualModel: 'deepseek-v4.1-flash', usd: 4, calls: 1, inputTokens: 10, outputTokens: 5, priced: true },
      ],
    }],
    timelineDays: [], timelineHours: [], heatmap: [], byPurpose: [], bySession: [],
  })
  let dashRendered = groupDash.render(dashProps)
  const dashExpand = findNode(dashRendered, (node) => node.type === 'button' && text(node) === 'groups.expand')
  assert(dashExpand !== null, 'report model table offers an expand routing groups button')
  assert(!text(dashRendered).includes('volcengine-ark-agentplan-dx/deepseek-v4.1-flash'), 'collapsed report hides merged provider targets')
  dashExpand.props.onClick()
  dashRendered = groupDash.render(dashProps)
  assert(text(dashRendered).includes('workbuddy/deepseek-v4.1-flash') && text(dashRendered).includes('volcengine-ark-agentplan-dx/deepseek-v4.1-flash'),
    'expanded report lists every routed provider/model ID')
  groupDash.close()
  delete document.addEventListener
  delete document.removeEventListener

  const dock = hookHarness(components['conversation.composer.dock'])
  dock.render({ sessionId: 'cache-a' })
  await settle('session-turns', 'cache-a', { turns: [], calls: 1, totalUsd: 1, pending: false })
  assert(dock.render({ sessionId: 'cache-a' }) !== null, 'dock renders the session snapshot')
  dock.render({ sessionId: 'cache-b' })
  // Returning before B finishes restores A immediately, but requests it again.
  const before = held.filter((entry) => entry.payload.action === 'session-turns' && entry.payload.sessionId === 'cache-a').length
  const restored = dock.render({ sessionId: 'cache-a', t: (key) => key })
  assert(restored !== null, 'returning to A paints its cached snapshot immediately')
  assert(text(restored).includes('↻') && findNode(restored, (node) => node.type === 'button')?.props.title.includes('state.cached'), 'cached figure is marked and describes its update status')
  assert(held.filter((entry) => entry.payload.action === 'session-turns' && entry.payload.sessionId === 'cache-a').length === before + 1, 'cached snapshot is refreshed in the background')
  await settle('session-turns', 'cache-b', { turns: [], calls: 1, totalUsd: 99, pending: false })
  assert(!text(dock.render({ sessionId: 'cache-a' })).includes('99'), 'late B response cannot replace A')
  const pendingProjection = { totalUsd: 0, calls: 1, turns: [], pending: true }
  const projected = dock.render({ sessionId: 'cache-a', useProjection: (key, select) => key === 'billTurns' ? select(pendingProjection) : null })
  assert(text(projected).includes('—'), 'a fresh pending projection takes precedence over a cached settled figure')
  await settle('session-turns', 'cache-a', { turns: [], calls: 1, totalUsd: 1, pending: false })
  dock.close()
  const realNow = Date.now
  try {
    const later = realNow() + 300001
    Date.now = () => later
    const expired = hookHarness(components['conversation.composer.dock'])
    assert(expired.render({ sessionId: 'cache-a' }) === null, 'an expired snapshot is not restored')
    expired.close()
  } finally { Date.now = realNow }

  // An active restored feed must expire even when its refresh fails.
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  let expiryCallback = null
  let fakeTime = realNow()
  let expiring
  try {
    Date.now = () => fakeTime
    globalThis.setTimeout = (fn, delay, ...args) => {
      if (delay > 299000) { expiryCallback = fn; return 'expiry-test' }
      return realSetTimeout(fn, delay, ...args)
    }
    globalThis.clearTimeout = (id) => { if (id !== 'expiry-test') realClearTimeout(id) }
    expiring = hookHarness(components['conversation.composer.dock'])
    expiring.render({ sessionId: 'expiry-live' })
    await settle('session-turns', 'expiry-live', { turns: [], calls: 1, totalUsd: 1, pending: false })
    expiring.render({ sessionId: 'other-live' })
    assert(expiring.render({ sessionId: 'expiry-live' }) !== null, 'active feed restores the cached answer')
    await settle('session-turns', 'expiry-live', { error: 'unavailable' })
    fakeTime += 300001
    assert(typeof expiryCallback === 'function', 'active snapshot has an expiry timer')
    expiryCallback()
    assert(expiring.render({ sessionId: 'expiry-live' }) === null, 'active snapshot expires after failed refresh')
  } finally {
    if (expiring) expiring.close()
    Date.now = realNow
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  let interval
  let sidebar
  let retryHover
  try {
    globalThis.setInterval = (fn) => { interval = fn; return 'interval-test' }
    globalThis.clearInterval = (id) => { if (id !== 'interval-test') realClearInterval(id) }
    sidebar = hookHarness(components['sidebar.footer.action'])
    sidebar.render({})
    await settle('periods', undefined, { rev: 'unchanged', periods: { day: 1 } })
    retryHover = hookHarness(components['sidebar.session.row.hover'])
    retryHover.render({ sessionId: 'retry' })
    await settle('session-cost', 'retry', { calls: 0, incomplete: true })
    interval()
    assert(held.some((entry) => entry.payload.action === 'session-cost' && entry.payload.sessionId === 'retry'), 'incomplete data retries even with an unchanged spend revision')
    await settle('session-cost', 'retry', { error: 'temporary' })
    interval()
    assert(held.some((entry) => entry.payload.action === 'session-cost' && entry.payload.sessionId === 'retry'), 'API errors retry even with an unchanged spend revision')
  } finally {
    if (retryHover) retryHover.close()
    if (sidebar) sidebar.close()
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
  delete react.useState
  delete react.createElement
  react.runEffect = () => {}
}
delete globalThis.fetch

// Read the source once: several checks below are lints over what ships rather
// than over an API widened for tests.
const source = readFileSync(clientPath, 'utf8').replace(/\r\n/g, '\n')

console.log('stylesheet')
// The sheet is how this plugin gets the interactive states the shipped
// controls have. It must land, be keyed the way the host keys its own (so a
// reload replaces rather than stacks it), and address only prefixed classes —
// an unprefixed rule here would restyle the whole app.
assert(appended.length === 1, 'exactly one <style> tag is appended (got ' + appended.length + ')')
const sheet = appended[0]
assert(sheet.dataset.pluginCss === 'dsh-bill/bill.css', 'keyed on data-plugin-css')
assert(sheet.dataset.plugin === 'dsh-bill', 'attributed to this plugin')
const css = sheet.textContent
// Strip comments and unwrap the @media block, then read the text before each
// `{` as a selector list — commas inside declarations (font stacks, easing
// curves) make a single regex over the whole sheet unusable.
const flat = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{/g, '')
const selectors = [...flat.matchAll(/([^{}]+)\{/g)]
  .flatMap((m) => m[1].split(','))
  .map((s) => s.trim()).filter(Boolean)
const foreign = selectors.filter((s) => !s.startsWith('.dshbill-'))
assert(foreign.length === 0, 'every selector is scoped to .dshbill-*: ' + foreign.join(' | '))
// Hover without focus-visible is a mouse-only affordance; the shipped controls
// carry both, and a keyboard user must be able to see where they are.
assert(/:hover/.test(css) && /:focus-visible/.test(css), 'declares both hover and focus-visible states')

console.log('dock panel responsive layout')
const panelCss = /\.dshbill-panel\{([^}]*)\}/.exec(css)?.[1] || ''
const detailsCss = /\.dshbill-panel-details\{([^}]*)\}/.exec(css)?.[1] || ''
const labelCss = /\.dshbill-panel-details dt \.dshbill-name\{([^}]*)\}/.exec(css)?.[1] || ''
const valueCss = /(?:^|\n)\s*\.dshbill-panel-details dd\{([^}]*)\}/.exec(css)?.[1] || ''
assert(/width:min\(320px,calc\(100vw - 24px\)\)/.test(panelCss) && /max-width:calc\(100vw - 24px\)/.test(panelCss),
  'panel width stays stable and fits a narrow viewport')
assert(/grid-template-columns:minmax\(0,1fr\) minmax\(0,max-content\)/.test(detailsCss) && /overflow-x:hidden/.test(detailsCss),
  'labels yield space to intrinsic-width values without horizontal scrolling')
assert(/overflow:hidden/.test(labelCss) && /text-overflow:ellipsis/.test(labelCss) && /white-space:nowrap/.test(labelCss),
  'long labels truncate on one line')
assert(/white-space:nowrap/.test(valueCss), 'numeric values stay on one line')
assert(/el\('dt', \{ key: 'k' \+ i,[^}]*title: row\[3\] \|\| row\[0\]/.test(source),
  'truncated identifiers retain their full text in the title')

console.log('type ramp')
// Every size comes from the design system's composite font tokens — no literal
// that happens to look right, anywhere. The one off-ramp step this plugin needs
// (the dock's 12px/20px, copied from the shipped StatsLine) lives in the sheet
// as a CSS rule, exactly as upstream ships it, so the JS side is absolute.
const sizes = [...source.matchAll(/fontSize:\s*\d+/g)]
assert(sizes.length === 0, 'no hand-set font size remains (got ' + sizes.map((m) => m[0]).join(', ') + ')')
// Published steps, from the theme's design-platform tokens.
const RAMP = new Set(['xxxs-11', 'xxxs-strong-11', 'xxs-12', 'xxs-strong-12', 'xs-13', 'xs-strong-13',
  's-14', 's-strong-14', 'base-16', 'base-strong-16', 'm-18', 'l-20', 'xl-24'])
const steps = [...source.matchAll(/--dsw-font-([a-z0-9-]+)\)/g)].map((m) => m[1])
const offRamp = steps.filter((s) => s !== 'family' && !RAMP.has(s))
assert(steps.length > 0 && offRamp.length === 0,
  'every font token used is a published step' + (offRamp.length ? ': ' + offRamp.join(', ') : ''))

console.log('range windows')
// Rolling and calendar windows answer different questions, so the menu must
// offer both, and the shortest rolling window must be named in hours: a rolling
// day slides with the clock, and calling it "the last day" is exactly the
// ambiguity the second group exists to remove. Read off the source because the
// stub React above discards the element tree and the menu rows are data.
const rangesTable = /var RANGES = \[([\s\S]*?)\n    \]/.exec(source)
assert(rangesTable !== null, 'the windows are declared as one table')
if (rangesTable) {
  const rows = [...rangesTable[1].matchAll(/\{\s*id: '([^']+)',\s*group: '([^']+)',([^}]*)\}/g)]
    .map((m) => ({ id: m[1], group: m[2], rest: m[3] }))
  const ids = rows.map((r) => r.id)
  assert(ids.length >= 6, 'the table lists the windows: ' + ids.join(', '))
  assert(new Set(ids).size === ids.length, 'every window has its own id')
  assert(rows.filter((r) => r.group === 'day').map((r) => r.id).join(',') === 'today,yesterday',
    'the calendar group offers today and yesterday')
  const rolling = rows.filter((r) => r.group === 'rolling')
  assert(rolling.length > 0, 'rolling windows are offered')
  // Every rolling window carries its length in days, because that is what the
  // figures dividing by the window read. The 24-hour row is the one that also
  // carries hours — how it is named, and what its hint quotes.
  assert(rolling.every((r) => /days: [1-9]/.test(r.rest)),
    'every rolling window declares a positive day count: ' + rolling.map((r) => r.id + '(' + r.rest.trim() + ')').join(', '))
  assert(rolling.some((r) => /hours: 24/.test(r.rest)), 'the shortest rolling window is named in hours')
  assert(rows.some((r) => r.group === 'all'), 'all time is still offered')
}
// A calendar window asks by name and a rolling one by count: sending the wrong
// field would answer the other question without saying so.
assert(/day: range\.day/.test(source) && /rangeDays: range\.days/.test(source),
  'a calendar window asks by day, a rolling one by count')
// The 24-hour window is the one row whose name is not a day count, so the name
// has to be read before the all-time fallback no day count would take. The bug
// this pins is real: without it the row renders as "All time" and asks for the
// default window instead of its own.
const labelBody = /function rangeLabel\(t, range\) \{([\s\S]*?)\n    \}/.exec(source)
assert(labelBody !== null, 'rangeLabel is the one place a window is named')
if (labelBody) {
  const hours = labelBody[1].indexOf('range.hours')
  const allTime = labelBody[1].indexOf("t('range.all')")
  assert(hours >= 0 && allTime >= 0 && hours < allTime,
    'hours are read before the all-time fallback a dayless window would take')
}
// A session's tab has no window and no forecast, so its total quotes no rate:
// the fallback "rate" there is the total divided by one, said twice. What it
// does say is how many delegated sessions the figure folds in.
assert(/hint: sessionScope[\s\S]{0,240}?kpi\.delegated/.test(source),
  'a session total names its delegated sessions')
assert(!/hint: sessionScope \? totalHint/.test(source),
  'a session total quotes no window rate')
// A window under a week has no rate worth extrapolating a month from.
assert(/forecastable && fc && fc\.per30dUsd > 0/.test(source), 'the monthly estimate is gated on a long enough window')
// A day or less is drawn from the hourly series the host already sends.
assert(/hourly \? bucketHours\(d\.timelineHours/.test(source), 'a day or less is charted by the hour')
// `type: 'label'` and `type: 'separator'` are the shipped Menu's grouping rows.
assert(/type: 'label'/.test(source) && /type: 'separator'/.test(source),
  'the menu groups its rows the way the shipped Menu expects')

console.log('timeline helpers')
// The chart's arithmetic is module-private and pure, so it is lifted out of the
// source and run here: the stub React discards the element tree, but bucketing,
// stacking and scale are numbers, and numbers can be checked.
const chartBlock = /\n    var SERIES_COLORS = [\s\S]*?\n(?=    \/\*\* The timeline's heading)/.exec(source)
assert(chartBlock !== null, 'the chart helpers are one block')
if (chartBlock) {
  const lib = new Function('monthDay', 'modelLabel', chartBlock[0]
    + '\nreturn { modelPalette, segmentsOf, granOf, bucketDays, bucketTitle, niceCeil }')(
    (day) => String(day).slice(5), (row) => row.displayName || row.model)
  const t = (key) => key

  // Granularity follows the number of days, so a year is months, not slivers.
  assert(lib.granOf(30) === 'day' && lib.granOf(90) === 'week' && lib.granOf(365) === 'month',
    'a month is days, a quarter weeks, a year months')

  // Weeks start on Monday and partial weeks sum only the days they hold.
  // 2026-09-27 is a Sunday; 09-28 opens the next week.
  const days = ['2026-09-26', '2026-09-27', '2026-09-28', '2026-09-29'].map((day, i) =>
    ({ day, usd: i + 1, calls: 1, models: { 'p/a': i + 1 } }))
  const weeks = lib.bucketDays(days, 'week')
  assert(weeks.length === 2 && weeks[0].key === '2026-09-21' && weeks[1].key === '2026-09-28',
    'weeks are keyed by their Monday (got ' + weeks.map((w) => w.key).join(',') + ')')
  assert(weeks[0].usd === 3 && weeks[1].usd === 7 && weeks[1].models['p/a'] === 7,
    'a week sums its days and their split')
  assert(lib.bucketTitle(weeks[0], 'week') === '2026-09-26 – 09-27',
    'a partial week is titled by the days it holds')
  const months = lib.bucketDays(days, 'month')
  assert(months.length === 1 && months[0].key === '2026-09' && months[0].calls === 4, 'months group by YYYY-MM')

  // Colour follows the model: seven slots and grey "other" once there are nine.
  const nine = Array.from({ length: 9 }, (_, i) => ({ provider: 'p', model: 'm' + i, usd: 9 - i }))
  const pal = lib.modelPalette(nine, t)
  assert(pal.slotted('p/m0') && pal.slotted('p/m6') && !pal.slotted('p/m7') && !pal.slotted('p/m8'),
    'nine models keep seven colours and fold the rest')
  assert(pal.colorOf('p/m0') !== pal.colorOf('p/m1'), 'slotted models get their own colours')
  const eight = lib.modelPalette(nine.slice(0, 8), t)
  assert(eight.slotted('p/m7'), 'exactly eight models all keep a colour')

  // Segments: slotted models bottom up, the rest as other, the unsplit
  // remainder of an archived day as archived — and rounding is not archived.
  const segs = lib.segmentsOf({ usd: 10, models: { 'p/m0': 4, 'p/m8': 1 } }, pal)
  assert(segs.map((x) => x.key + '=' + x.usd).join(',') === 'p/m0=4,other=1,archived=5',
    'a bar splits into models, other, and archived (got ' + segs.map((x) => x.key + '=' + x.usd).join(',') + ')')
  const rounded = lib.segmentsOf({ usd: 1.0000004, models: { 'p/m0': 1 } }, pal)
  assert(rounded.length === 1, 'a rounding remainder is not drawn as archived')

  // The scale tops out at a figure a person would write down.
  assert(lib.niceCeil(0.73) === 0.8 && lib.niceCeil(1.3) === 1.5 && lib.niceCeil(10.4) === 15
    && lib.niceCeil(41) === 50 && lib.niceCeil(0) === 1, 'the scale rounds up to a round step × 10ⁿ')
}

console.log('dock panel models')
// The panel reports what the conversation cost, and a delegated agent usually
// runs a different model than its parent, so the list is the two by-model
// tables merged. The merge is arithmetic, so it is lifted out and run here.
const mergeSrc = /\n    function mergeModels\(own, delegated\) \{[\s\S]*?\n    \}\n/.exec(source)
assert(mergeSrc !== null, 'the dock panel merges its model tables in one helper')
if (mergeSrc) {
  const keySrc = /\n    function modelKey\(row\) \{[\s\S]*?\n    \}\n/.exec(source)
  const mergeModels = new Function(keySrc[0] + mergeSrc[0] + '\nreturn mergeModels')()
  const merged = mergeModels(
    [{ provider: 'p', model: 'm-main', displayName: 'Main', usd: 1, calls: 2, peakUsd: 0, offPeakUsd: 1 }],
    [
      { provider: 'p', model: 'm-main', displayName: 'Main', usd: 2, calls: 3, peakUsd: 2, offPeakUsd: 0 },
      { provider: 'p', model: 'm-sub', displayName: null, usd: 5, calls: 1, peakUsd: 0, offPeakUsd: 0 },
    ])
  assert(merged.length === 2, 'one row per model, whichever session paid (got ' + merged.length + ')')
  assert(merged[0].model === 'm-sub', 'the merged list stays sorted by spend')
  const shared = merged.find((row) => row.model === 'm-main')
  assert(shared.usd === 3 && shared.calls === 5 && shared.peakUsd === 2 && shared.offPeakUsd === 1,
    'a model both sides ran folds into one row (got ' + JSON.stringify(shared) + ')')
  const onlyDelegated = mergeModels([], [{ provider: 'p', model: 'm-sub', usd: 2 }])
  assert(onlyDelegated.length === 1 && onlyDelegated[0].model === 'm-sub', 'a delegated-only model still lists')
}
// The panel's other figures cover the same bill as the headline.
assert(/fmtInt\(totalCalls\)/.test(source), 'the call count includes the delegated calls')

console.log('dictionaries')
// The dictionaries are module-private, so their keys are read off the source.
function dictKeys(name) {
  const start = source.indexOf('var ' + name + ' = {')
  if (start < 0) return null
  const end = source.indexOf('\n    }', start)
  const body = source.slice(start, end)
  return new Set([...body.matchAll(/^\s{6}'([^']+)':/gm)].map((m) => m[1]))
}
const zh = dictKeys('DICT_ZH')
const en = dictKeys('DICT_EN')
assert(zh !== null && zh.size > 50, 'DICT_ZH found with ' + (zh ? zh.size : 0) + ' keys')
assert(en !== null && en.size > 50, 'DICT_EN found with ' + (en ? en.size : 0) + ' keys')
if (zh && en) {
  const missingEn = [...zh].filter((k) => !en.has(k))
  const missingZh = [...en].filter((k) => !zh.has(k))
  // The locale service rejects an unbalanced registration at runtime, which
  // would take the whole page down; catching it here is strictly cheaper.
  assert(missingEn.length === 0, 'every zh key has an en translation' + (missingEn.length ? ': missing ' + missingEn.join(', ') : ''))
  assert(missingZh.length === 0, 'every en key has a zh translation' + (missingZh.length ? ': missing ' + missingZh.join(', ') : ''))
  // A window measured in hours needs its own wording in both dictionaries —
  // English would otherwise read "24 days" — and a key the code names but the
  // dictionary lacks renders as its own name, so presence is worth asserting.
  for (const key of ['kpi.totalHint.hours', 'kpi.forecastHint.b.one']) {
    assert(zh.has(key) && en.has(key), 'both dictionaries carry ' + key)
  }
  // A key the source names but neither dictionary carries renders as its own
  // name — "1kpi.totalHint.one · ¥1.91" in the report — and a key renamed on
  // one side only is the easy mistake. Read off the keys of every `t(...)`
  // call whose argument is literal; a ternary picks one of two, so both are
  // read. An argument built by concatenation ('surfaces.' + key) is not a key
  // and is skipped — the parity check above already covers its parts.
  const named = new Set()
  for (const call of source.matchAll(/\bt\(([^)]*)\)/g)) {
    if (call[1].includes('+')) continue
    for (const literal of call[1].matchAll(/'([^']+)'/g)) named.add(literal[1])
  }
  const unknown = [...named].filter((k) => !zh.has(k) || !en.has(k))
  assert(named.size > 30, 'the source names ' + named.size + ' literal keys')
  assert(unknown.length === 0, 'every key the source names is translated in both dictionaries'
    + (unknown.length ? ': ' + unknown.join(', ') : ''))
}

console.log('dictionary values are literals')
// A global find-and-replace over UI strings once rewrote the dictionary's own
// values into `t(...)` calls, which throws at module scope. Values must be
// plain strings.
const dictBodies = source.slice(source.indexOf('var DICT_ZH'), source.indexOf('function fallbackT'))
assert(!/':\s*t\(/.test(dictBodies), 'no dictionary value calls t()')

console.log(failed === 0 ? '\nALL PASSED' : `\n${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
