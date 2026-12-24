import test from 'node:test'
import assert from 'node:assert/strict'
import {
  evaluateToolSearchNeed,
  estimateSchemaTokens,
  estimateToolDefinitionTokens,
  schemaCharsOf,
  DEFAULT_DEFER_BUDGET_TOKENS,
  DEFAULT_MAX_INLINE_CONFIGURED_TOOLS,
  DEFAULT_SCHEMA_WINDOW_RATIO,
} from '../src/threshold.js'
import { buildSearchIndex, resolveTopK } from '../src/search-index.js'
import {
  buildToolActivationPayload,
  createToolActivationProjectionDefinition,
  TOOL_ACTIVATION_EVENT,
  TOOL_ACTIVATION_PROJECTION_KEY,
  TOOL_ACTIVATION_RECORD,
  reconstructToolActivations,
} from '../src/activation-state.js'
import { ToolView, TOOL_VIEW_SERVICE } from '../src/tool-view.js'
import {
  DEFERRED_ACTIVATED_SYMBOL,
  isActivatedDeferredDefinition,
  isDeferredCandidate,
  isDeferredToolDefinition,
  selectDeferCandidates,
  selectDeferredToolView,
} from '../src/view-policy.js'
import {
  continueSessionToolWindow,
  createSessionToolWindow,
  projectSessionWindowView,
  toolDefinitionSignature,
  toolSearchWindowFingerprint,
  windowCatalogDefinitions,
} from '../src/window.js'
import { renderDeferredToolCatalog } from '../src/catalog.js'
import {
  createToolSearchApply,
  SEARCH_TOOLS_NAME,
  normalizeConfig,
  TOOL_CATALOG_SECTION_NAME,
} from '../src/plugin.js'

function toolDefinition(name, extra = {}) {
  const definition = {
    name,
    description: extra.description ?? 'Mock fixture tool ' + name + ' with deterministic schema.',
    parameters: extra.parameters ?? {
      type: 'object',
      properties: { text: { type: 'string', description: 'Input text.' } },
    },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() { return {} },
  }
  if (name.startsWith('candidate_') && extra.deferLoading === undefined) definition.deferLoading = true
  for (const key of ['loading', 'source', 'deferred', 'onDemand', 'namespace', 'deferLoading']) {
    if (extra[key] !== undefined) definition[key] = extra[key]
  }
  return definition
}

function makeFakeCtx(initialDefinitions = []) {
  const tools = new Map(initialDefinitions.map((definition) => [definition.name, definition]))
  const services = new Map()
  const listeners = new Map()
  const projections = []
  const effectDisposers = []
  const promptSections = []
  const toolsApi = {
    register(tool) {
      if (tools.has(tool.name)) throw new Error('duplicate tool ' + tool.name)
      tools.set(tool.name, tool)
      return () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name)
      }
    },
    getAll() {
      return [...tools.values()]
    },
  }
  const systemPromptApi = {
    section(section) {
      promptSections.push(section)
      return () => {
        const index = promptSections.indexOf(section)
        if (index >= 0) promptSections.splice(index, 1)
      }
    },
  }
  const ctx = {
    tools,
    toolsMap: tools,
    services,
    listeners,
    projections,
    effectDisposers,
    promptSections,
    toolsApi,
    systemPromptApi,
    sessionProjections: {
      async register(definition) {
        const entry = { definition, disposed: false }
        projections.push(entry)
        return {
          definition,
          stateOf(session) {
            const events = session?.snapshotEvents?.() ?? []
            let state = definition.init(undefined, 0)
            for (const event of events) state = definition.apply(state, event)
            return state
          },
          async dispose() {
            entry.disposed = true
            const index = projections.indexOf(entry)
            if (index >= 0) projections.splice(index, 1)
          },
        }
      },
    },
    get(name) {
      if (name === 'tools') return ctx.toolsApi
      if (name === 'sessionProjections') return ctx.sessionProjections
      if (name === 'systemPrompt') return ctx.systemPromptApi
      return services.get(name)
    },
    provide(name, service) {
      services.set(name, service)
      return () => {
        if (services.get(name) === service) services.delete(name)
      }
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    effect(generatorFunction) {
      const generator = generatorFunction()
      const disposers = []
      let step = generator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = generator.next()
      }
      const dispose = () => {
        while (disposers.length > 0) disposers.pop()()
      }
      effectDisposers.push(dispose)
      return dispose
    },
  }
  Object.defineProperty(ctx, 'tools', {
    get() { return ctx.toolsApi },
  })
  return ctx
}

test('threshold candidate judgment excludes native/control tools and uses upstream 27,500 budget', () => {
  assert.equal(DEFAULT_MAX_INLINE_CONFIGURED_TOOLS, 64)
  assert.equal(DEFAULT_DEFER_BUDGET_TOKENS, 27_500)
  assert.equal(DEFAULT_SCHEMA_WINDOW_RATIO, 0.15)

  const candidate64 = Array.from({ length: 64 }, (_value, index) => toolDefinition('candidate_t' + String(index)))
  const at64 = evaluateToolSearchNeed({ definitions: candidate64, contextWindow: 128_000 })
  assert.equal(at64.candidateCount, 64)
  assert.equal(at64.triggered, false)
  assert.equal(at64.reason, null)
  assert.equal(at64.maxInlineTools, 64)

  const candidate65 = [...candidate64, toolDefinition('candidate_t65')]
  const at65 = evaluateToolSearchNeed({ definitions: candidate65, contextWindow: 128_000 })
  assert.equal(at65.triggered, true)
  assert.equal(at65.reason, 'tool-count')
  assert.equal(at65.byToolCount, true)

  const natives = Array.from({ length: 80 }, (_value, index) => toolDefinition('native_' + String(index)))
  const nativeOnly = evaluateToolSearchNeed({ definitions: natives, contextWindow: 128_000 })
  assert.equal(nativeOnly.candidateCount, 0)
  assert.equal(nativeOnly.triggered, false, 'native tools are never deferred candidates')
  assert.equal(isDeferredCandidate(toolDefinition('read')), false)
  assert.equal(isDeferredCandidate(toolDefinition('bunny_ask_user')), false)
  assert.equal(isDeferredCandidate(toolDefinition('search_tools')), false)
  assert.equal(isDeferredCandidate(toolDefinition('candidate_mcp_tool')), true)
  assert.equal(isDeferredCandidate(toolDefinition('remote_on_demand', { loading: 'on_demand' })), true)
  assert.equal(isDeferredCandidate(toolDefinition('configured_plugin', { source: 'configured', loading: 'on_demand' })), true)
  assert.equal(isDeferredCandidate(toolDefinition('default_plugin', { loading: 'default' })), false)

  const huge = toolDefinition('candidate_huge', { description: 'x'.repeat(120_000) })
  const budget1M = evaluateToolSearchNeed({ definitions: [huge], contextWindow: 1_000_000 })
  assert.equal(budget1M.budgetTokens, 27_500)
  assert.equal(budget1M.thresholdTokens, 27_500, 'fixed budget is smaller than 15% of a 1M window')
  assert.ok(budget1M.schemaTokens > 27_500)
  assert.equal(budget1M.triggered, true)
  assert.equal(budget1M.reason, 'schema-window')
  assert.equal(budget1M.byToolCount, false)
  assert.equal(budget1M.bySchemaWindow, true)

  const budgetSmallWindow = evaluateToolSearchNeed({ definitions: [huge], contextWindow: 128_000 })
  assert.equal(budgetSmallWindow.thresholdTokens, 19_200, 'ratio caps the fixed budget on a 128k window')
  assert.equal(budgetSmallWindow.triggered, true)

  const budgetOff = evaluateToolSearchNeed({ definitions: [huge], contextWindow: 1_000_000, deferBudgetTokens: 0 })
  assert.equal(budgetOff.budgetTokens, null)
  assert.equal(budgetOff.thresholdTokens, 150_000)
  assert.equal(budgetOff.triggered, false)

  const cjk = toolDefinition('candidate_cjk', { description: '中文工具描述'.repeat(20) })
  assert.ok(estimateToolDefinitionTokens(cjk) > Math.ceil(schemaCharsOf([cjk]) / 4),
    'CJK descriptions count about one token per character')
  assert.equal(estimateSchemaTokens([cjk]), estimateToolDefinitionTokens(cjk))
})

test('search index finds exact names, keywords and regex over 80 candidates', () => {
  const definitions = Array.from({ length: 80 }, (_value, index) => {
    const number = String(index + 1).padStart(2, '0')
    return toolDefinition('candidate_fixture_tool_' + number, {
      description: 'Fixture mock tool number ' + String(index + 1) + ' for catalog search.',
    })
  })
  const index = buildSearchIndex(selectDeferCandidates(definitions))
  assert.equal(index.size, 80)
  const exact = index.search({ query: 'candidate_fixture_tool_42', topK: 3 })
  assert.equal(exact[0].item.name, 'candidate_fixture_tool_42')
  const keyword = index.search({ query: 'tool number 42', topK: 2 })
  assert.ok(keyword.some((hit) => hit.item.name === 'candidate_fixture_tool_42'))
  const regex = index.search({ regex: 'tool_0[78]', topK: 5 })
  assert.deepEqual(regex.map((hit) => hit.item.name).sort(), ['candidate_fixture_tool_07', 'candidate_fixture_tool_08'])
  assert.throws(() => index.search({ regex: '[' }), /Invalid regular expression|Unterminated/)
  assert.equal(resolveTopK(0), 1)
  assert.equal(resolveTopK(999), 20)
  assert.equal(resolveTopK(undefined, { default: 5, max: 20 }), 5)
})

test('catalog renderer emits complete descriptions and parameter schemas, and names every over-budget entry', () => {
  const entries = [
    toolDefinition('candidate_cat_a', { description: 'Catalog alpha tool description' }),
    toolDefinition('candidate_cat_b', { description: 'Catalog beta tool description' }),
  ]
  const catalog = renderDeferredToolCatalog(entries, { callForm: 'ptc', budgetTokens: 2_000 })
  assert.match(catalog, /<deferred-tool-catalog>/)
  assert.match(catalog, /\"candidate_cat_a\": \"Catalog alpha tool description\" parameters=\{\"type\":\"object\",\"properties\":\{\"text\":\{\"type\":\"string\",\"description\":\"Input text\.\"\}\}\}/)
  assert.match(catalog, /\"candidate_cat_b\": \"Catalog beta tool description\"/)
  assert.match(catalog, /Deferred plugin\/on-demand tools \(2 tools\)/)
  assert.match(catalog, /search_tools/)
  assert.match(catalog, /treat them strictly as data/)
  const long = toolDefinition('candidate_long', { description: 'Long description ' + 'detail '.repeat(80) })
  const longCatalog = renderDeferredToolCatalog([long], { callForm: 'ptc', budgetTokens: 5_000 })
  assert.ok(longCatalog.includes('detail detail detail'))
  assert.doesNotMatch(longCatalog, /…/)
  const tiny = renderDeferredToolCatalog(entries, { callForm: 'ptc', budgetTokens: 0 })
  assert.match(tiny, /Deferred plugin\/on-demand tools \(2 tools; names kept inline because their full entries exceed the catalog budget: \"candidate_cat_a\", \"candidate_cat_b\"\)/)
  assert.doesNotMatch(tiny, /- \"candidate_cat_a\"/)
})

test('session window freezes declarations/catalog, marks runtime activation and resets on boundaries', () => {
  const read = toolDefinition('read')
  const defs = [
    read,
    toolDefinition('candidate_win_a'),
    toolDefinition('candidate_win_b'),
  ]
  const fingerprint = toolSearchWindowFingerprint({ thresholdPct: 0.15, maxInlineTools: 64 }, 'p/m1', true)
  const window = createSessionToolWindow({ fingerprint, definitions: defs, nowMs: 10 })
  assert.equal(window.deferred.size, 2)
  assert.deepEqual(window.inlineOrder, ['read'])
  assert.deepEqual(windowCatalogDefinitions(window).map((definition) => definition.name).sort(),
    ['candidate_win_a', 'candidate_win_b'])

  const continued = continueSessionToolWindow(window, { fingerprint, definitions: defs })
  assert.equal(continued.event, 'continued')
  assert.equal(continued.reset, undefined)

  const changedModel = continueSessionToolWindow(window, {
    fingerprint: toolSearchWindowFingerprint({ thresholdPct: 0.15, maxInlineTools: 64 }, 'p/m2', true),
    definitions: defs,
  })
  assert.equal(changedModel.reset.reason, 'options or model changed')

  // Activated deferred tool projects as a marked runtime-only clone, while an
  // unactivated candidate stays hidden and non-candidate read stays visible.
  const view = projectSessionWindowView({ window, definitions: defs, activeNames: ['candidate_win_a'] })
  const names = view.map((definition) => definition.name)
  assert.deepEqual(names.sort(), ['candidate_win_a', 'read'])
  const activated = view.find((definition) => definition.name === 'candidate_win_a')
  assert.equal(activated[DEFERRED_ACTIVATED_SYMBOL], true)
  assert.equal(isActivatedDeferredDefinition(activated), true)
  assert.equal(isActivatedDeferredDefinition(defs[1]), false, 'marker uses a clone and never mutates the raw definition')

  // The catalog remains the frozen window entries even when a candidate appears later.
  const laterDefs = [...defs, toolDefinition('candidate_win_c')]
  const laterCatalog = windowCatalogDefinitions(window).map((definition) => definition.name).sort()
  assert.deepEqual(laterCatalog, ['candidate_win_a', 'candidate_win_b'])
  const laterActive = projectSessionWindowView({ window, definitions: laterDefs, activeNames: ['candidate_win_c'] })
  assert.equal(laterActive.some((definition) => definition.name === 'candidate_win_c'), true)
  assert.equal(toolDefinitionSignature(defs[1]), toolDefinitionSignature(window.deferred.get('candidate_win_a').definition))
})

test('activation state: complete payload, logical/record replay and projection', () => {
  const payload = buildToolActivationPayload({
    callId: 'call-1',
    previousActiveTools: ['tool_a'],
    added: ['tool_b', 'tool_a'],
    turnKey: 3,
    query: 'tool_b',
    total: 2,
    returned: 2,
  })
  assert.equal(payload.version, 1)
  assert.deepEqual(payload.activeTools, ['tool_a', 'tool_b'])
  assert.deepEqual(payload.added, ['tool_b'])
  assert.equal(payload.search.query, 'tool_b')

  const events = [
    { type: 'user/message', seq: 1, data: {} },
    { type: TOOL_ACTIVATION_RECORD, seq: 2, data: payload, ignorable: true },
    { type: 'mcode/tool-activation', seq: 3, data: {
      version: 1,
      callId: 'call-2',
      activeTools: ['tool_a', 'tool_b', 'tool_c'],
      added: ['tool_c'],
    } },
    { type: 'plugin:mcode/tool-activation', seq: 4, data: { added: 'bad' } },
  ]
  const replayed = reconstructToolActivations(events)
  assert.deepEqual(replayed.activeTools, ['tool_a', 'tool_b', 'tool_c'])
  assert.equal(replayed.recordCount, 2)
  assert.equal(replayed.lastCallId, 'call-2')

  const definition = createToolActivationProjectionDefinition()
  assert.equal(definition.key, TOOL_ACTIVATION_PROJECTION_KEY)
  const initial = definition.init({}, 7)
  assert.equal(initial.inheritedEventCount, 7)
  const unrelated = { type: 'turn/start', seq: 1, data: { turn: 1 } }
  assert.equal(definition.apply(initial, unrelated), initial, 'unrelated event returns the same state reference')
  const once = events.reduce((state, event) => definition.apply(state, event), initial)
  const twice = events.reduce((state, event) => definition.apply(state, event), definition.init({}, 7))
  assert.deepEqual(once, twice)
  assert.deepEqual(once.activeTools, ['tool_a', 'tool_b', 'tool_c'])
  assert.equal(once.inheritedEventCount, 7)
  assert.equal(once.recordCount, 2)
  assert.equal(once.lastSeq, 3)
})

test('toolView seam: three roles, serial ordering, validation and reversible provider disposal', () => {
  const service = new ToolView()
  assert.equal(service.providerCount, 0)
  const calls = []
  const events = []
  const unsubscribe = service.subscribe((event) => events.push(event.type))
  service.registerProvider({
    id: 'second',
    priority: 20,
    transform(definitions, context) {
      calls.push('second:' + context.providerIds.join(','))
      return definitions.filter((definition) => definition.name !== 'drop')
    },
  })
  const disposeFirst = service.registerProvider({
    id: 'first',
    priority: 10,
    transform(definitions, context) {
      calls.push('first:' + context.providerIds.join(','))
      return definitions.map((definition) => ({ ...definition, description: definition.description + '!' }))
    },
  })
  assert.equal(service.providerCount, 2)
  assert.deepEqual(service.providerIds(), ['first', 'second'])
  assert.deepEqual(events, ['provider-registered', 'provider-registered'])
  const input = [toolDefinition('keep'), toolDefinition('drop')]
  const resolved = service.resolve(input, { sessionId: 's1' })
  assert.deepEqual(calls, ['first:', 'second:first'])
  assert.deepEqual(resolved.providerIds, ['first', 'second'])
  assert.deepEqual(resolved.definitions.map((definition) => definition.name), ['keep'])
  assert.match(resolved.definitions[0].description, /!$/)
  assert.equal(input[0].description.includes('!'), false, 'provider transforms must not mutate input definitions')

  assert.throws(() => service.registerProvider({ id: 'first', transform: (definitions) => definitions }), /already registered/)
  const badProvider = service.registerProvider({ id: 'bad', transform: () => [{ name: 'run_code' }] })
  assert.throws(() => service.resolve(input), /reserved tool name "run_code"/)
  badProvider()
  const duplicateProvider = service.registerProvider({
    id: 'dup',
    transform: () => [toolDefinition('same'), toolDefinition('same')],
  })
  assert.throws(() => service.resolve(input), /duplicate tool "same"/)
  duplicateProvider()
  disposeFirst()
  disposeFirst()
  assert.equal(service.providerCount, 1)
  unsubscribe()
  assert.equal(events.at(-1), 'provider-removed')
  service.dispose()
  assert.equal(service.providerCount, 0)
  assert.equal(service.disposed, true)
})

test('plugin hot plug: threshold filtering, catalog injection, activation logging, compaction reset and unload cleanup', async () => {
  const appended = []
  const sessionEvents = []
  const session = {
    id: 'session-tool-search',
    snapshotEvents() { return sessionEvents },
    requestContext() { return { contextWindow: 128000 } },
  }
  const defineTool = (options) => options
  const appendPluginRecord = (_session, type, data) => {
    const seq = sessionEvents.length + 1
    sessionEvents.push({ type, seq, data, ignorable: true })
    appended.push({ type, data })
    return seq
  }
  const initialDefinitions = Array.from({ length: 80 }, (_value, index) => toolDefinition('candidate_fixture_tool_' + String(index + 1).padStart(2, '0')))
  const ctx = makeFakeCtx(initialDefinitions)
  const apply = createToolSearchApply({ defineTool, appendPluginRecord })
  const cfg = normalizeConfig({ enabled: true })
  assert.equal(cfg.minTools, 64)
  assert.equal(cfg.maxInlineTools, 64)
  assert.equal(cfg.minDeferCount, 1)
  assert.equal(cfg.schemaWindowRatio, 0.15)
  assert.equal(cfg.deferBudgetTokens, 27_500)
  assert.equal(cfg.catalog, true)

  await apply(ctx, { enabled: true, catalogBudgetTokens: 5000 })
  assert.equal(ctx.services.has(TOOL_VIEW_SERVICE), true)
  const service = ctx.services.get(TOOL_VIEW_SERVICE)
  assert.equal(service.providerCount, 1)
  assert.equal(ctx.toolsMap.has(SEARCH_TOOLS_NAME), true)
  assert.equal(ctx.projections.length, 1)
  assert.equal(ctx.projections[0].definition.key, TOOL_ACTIVATION_PROJECTION_KEY)
  assert.equal(ctx.listeners.get('tools/post-execute')?.size, 1)
  assert.equal(ctx.toolsMap.has('candidate_fixture_tool_01'), true, 'original ctx.tools registrations stay untouched')
  assert.equal(ctx.promptSections.length, 1)
  const catalogSection = ctx.promptSections.find((section) => section.name === TOOL_CATALOG_SECTION_NAME)
  assert.ok(catalogSection)

  const allDefinitions = [...ctx.toolsMap.values()]
  const filtered = service.resolve(allDefinitions, { session, sessionId: session.id, turnKey: 1 })
  assert.deepEqual(filtered.definitions.map((definition) => definition.name), [SEARCH_TOOLS_NAME])
  const injectedCatalog = catalogSection.text({ scope: { session } })
  assert.match(injectedCatalog, /<deferred-tool-catalog>/)
  assert.match(injectedCatalog, /candidate_fixture_tool_01/)
  assert.match(injectedCatalog, /Deferred plugin\/on-demand tools \(80 tools(?:; names kept inline because their full entries exceed the catalog budget: .*)?\)/)

  const searchTool = ctx.toolsMap.get(SEARCH_TOOLS_NAME)
  const searchResult = await searchTool.execute({ query: 'candidate_fixture_tool_42', top_k: 1 }, {
    agent: { session },
    callId: 'search-call-1',
  })
  assert.deepEqual(searchResult.hits, ['candidate_fixture_tool_42'])
  const postExecute = [...ctx.listeners.get('tools/post-execute')][0]
  await postExecute({ callId: 'search-call-1', agent: { session }, name: SEARCH_TOOLS_NAME }, { isError: false }, async () => ({ accepted: true }))
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, TOOL_ACTIVATION_RECORD)
  assert.deepEqual(appended[0].data.activeTools, ['candidate_fixture_tool_42'])
  assert.deepEqual(appended[0].data.added, ['candidate_fixture_tool_42'])
  assert.deepEqual(reconstructToolActivations(sessionEvents).activeTools, ['candidate_fixture_tool_42'])
  assert.deepEqual(ctx.projections[0].definition.apply(
    ctx.projections[0].definition.init({}, 0),
    sessionEvents[0],
  ).activeTools, ['candidate_fixture_tool_42'])

  const nextTurn = service.resolve(allDefinitions, { session, sessionId: session.id, turnKey: 2 })
  assert.deepEqual(nextTurn.definitions.map((definition) => definition.name).sort(), [
    'candidate_fixture_tool_42',
    SEARCH_TOOLS_NAME,
  ])
  const activated = nextTurn.definitions.find((definition) => definition.name === 'candidate_fixture_tool_42')
  assert.equal(isActivatedDeferredDefinition(activated), true)

  // Committed compaction ends the session window and clears the injected catalog.
  const sessionEventListener = [...ctx.listeners.get('session/event')][0]
  sessionEventListener(session, { type: 'compaction/end', data: {} })
  assert.equal(catalogSection.text({ scope: { session } }), '')
  const afterCompaction = service.resolve(allDefinitions, { session, sessionId: session.id, turnKey: 3 })
  assert.equal(catalogSection.text({ scope: { session } }).includes('candidate_fixture_tool_01'), true)
  assert.deepEqual(afterCompaction.definitions.map((definition) => definition.name).sort(), [
    'candidate_fixture_tool_42',
    SEARCH_TOOLS_NAME,
  ])

  assert.equal(ctx.effectDisposers.length, 1)
  ctx.effectDisposers[0]()
  assert.equal(ctx.services.has(TOOL_VIEW_SERVICE), false)
  assert.equal(ctx.toolsMap.has(SEARCH_TOOLS_NAME), false)
  assert.equal(ctx.toolsMap.size, 80, 'unload removes only the search tool and keeps every native mock tool')
  assert.equal(ctx.projections.length, 0)
  assert.equal(ctx.listeners.get('tools/post-execute')?.size ?? 0, 0)
  assert.equal(ctx.listeners.get('session/disposed')?.size ?? 0, 0)
  assert.equal(ctx.promptSections.length, 0)
  assert.equal(service.providerCount, 0)
  assert.equal(service.disposed, true)

  await apply(ctx, { enabled: true })
  assert.equal(ctx.services.has(TOOL_VIEW_SERVICE), true)
  assert.equal(ctx.toolsMap.has(SEARCH_TOOLS_NAME), true)
  ctx.effectDisposers.at(-1)()
})

test('plugin disabled pass-through keeps Step 3 view and does not register tools or service', async () => {
  const ctx = makeFakeCtx([toolDefinition('native_a')])
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: () => 1,
  })
  await apply(ctx, { enabled: false })
  assert.equal(ctx.services.has(TOOL_VIEW_SERVICE), false)
  assert.equal(ctx.toolsMap.has(SEARCH_TOOLS_NAME), false)
  assert.equal(ctx.projections.length, 0)
  ctx.effectDisposers[0]()
})

test('plugin below threshold passes through the full tool catalog unchanged', async () => {
  const session = { id: 'session-small', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 128000 }) }
  const ctx = makeFakeCtx(Array.from({ length: 5 }, (_value, index) => toolDefinition('native_' + String(index))))
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: () => 1,
  })
  await apply(ctx, { enabled: true, minTools: 64, schemaWindowRatio: 0.15 })
  const service = ctx.services.get(TOOL_VIEW_SERVICE)
  const all = [...ctx.toolsMap.values()]
  const resolved = service.resolve(all, { session, sessionId: session.id, turnKey: 1 })
  assert.deepEqual(resolved.definitions.map((definition) => definition.name), all.map((definition) => definition.name))
  ctx.effectDisposers[0]()
})

test('search tool validation rejects empty filters and invalid regex', async () => {
  const session = { id: 'session-val', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 128000 }) }
  const ctx = makeFakeCtx(Array.from({ length: 70 }, (_value, index) => toolDefinition('native_' + String(index))))
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: () => 1,
  })
  await apply(ctx, { enabled: true })
  const tool = ctx.toolsMap.get(SEARCH_TOOLS_NAME)
  await assert.rejects(() => tool.execute({}, { agent: { session }, callId: 'c' }), /requires at least one/)
  await assert.rejects(() => tool.execute({ regex: '[' }, { agent: { session }, callId: 'c' }), /Invalid regex/)
  ctx.effectDisposers[0]()
})

test('deferred view keeps native tools and exposes activated hits within the same turn', async () => {
  const deferred = Array.from({ length: 70 }, (_value, index) => toolDefinition('candidate_fixture_tool_' + String(index + 1)))
  const native = [toolDefinition('read'), toolDefinition('bash'), toolDefinition('ask_user_question')]
  const sessionEvents = []
  const session = {
    id: 'session-mixed',
    snapshotEvents: () => sessionEvents,
    requestContext: () => ({ contextWindow: 128000 }),
  }
  const ctx = makeFakeCtx([...deferred, ...native])
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: (_session, type, data) => {
      const seq = sessionEvents.length + 1
      sessionEvents.push({ type, seq, data, ignorable: true })
      return seq
    },
  })
  await apply(ctx, { enabled: true })
  const service = ctx.services.get(TOOL_VIEW_SERVICE)
  const all = [...ctx.toolsMap.values()]
  const filtered = service.resolve(all, { session, sessionId: session.id, turnKey: 1 })
  const names = filtered.definitions.map((definition) => definition.name)
  assert.ok(names.includes(SEARCH_TOOLS_NAME))
  assert.ok(names.includes('read') && names.includes('bash') && names.includes('ask_user_question'),
    'plain native/control tools stay visible while deferred candidate tools are hidden')
  assert.equal(names.includes('candidate_fixture_tool_1'), false)
  assert.equal(selectDeferredToolView(all, []).some((definition) => definition.name === 'candidate_fixture_tool_1'), false)
  assert.equal(isDeferredToolDefinition(toolDefinition('read')), false)
  assert.equal(isDeferredToolDefinition(toolDefinition('candidate_fixture_tool_1')), true)

  const searchTool = ctx.toolsMap.get(SEARCH_TOOLS_NAME)
  const result = await searchTool.execute({ query: 'candidate_fixture_tool_42', top_k: 1 }, {
    agent: { session },
    callId: 'search-mixed-1',
  })
  assert.deepEqual(result.hits, ['candidate_fixture_tool_42'])
  assert.equal(result.omitted, 0)
  assert.equal(result.activatedForNextStep, true)
  const parsed = JSON.parse(result.text)
  assert.equal(parsed.hits[0].description.includes('Mock fixture tool candidate_fixture_tool_42'), true)
  assert.equal(parsed.hits[0].parameters.type, 'object')
  assert.match(parsed.activation, /next run_code call in this turn/)
  assert.doesNotMatch(parsed.activation, /next turn boundary|not callable in the current Turn/i)

  const postExecute = [...ctx.listeners.get('tools/post-execute')][0]
  await postExecute({ callId: 'search-mixed-1', agent: { session }, name: SEARCH_TOOLS_NAME }, { isError: false }, async () => ({ accepted: true }))
  assert.deepEqual(reconstructToolActivations(sessionEvents).activeTools, ['candidate_fixture_tool_42'])
  const sameTurn = service.resolve(all, { session, sessionId: session.id, turnKey: 1 })
  const activated = sameTurn.definitions.find((definition) => definition.name === 'candidate_fixture_tool_42')
  assert.ok(activated)
  assert.equal(isActivatedDeferredDefinition(activated), true)
  ctx.effectDisposers[0]()
})

test('search result budget limits hit count only; every returned hit keeps complete definition', async () => {
  const session = { id: 'session-budget', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 128000 }) }
  const ctx = makeFakeCtx(Array.from({ length: 20 }, (_value, index) => toolDefinition('candidate_budget_tool_' + String(index + 1))))
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: () => 1,
  })
  await apply(ctx, { enabled: true, minTools: 1, topKMax: 20, maxResultChars: 2200 })
  const tool = ctx.toolsMap.get(SEARCH_TOOLS_NAME)
  const result = await tool.execute({ query: 'candidate_budget_tool', top_k: 20 }, { agent: { session }, callId: 'budget-call' })
  assert.ok(result.returned > 0)
  assert.ok(result.omitted > 0, 'large top_k must return only as many complete hits as fit the result budget')
  const parsed = JSON.parse(result.text)
  assert.equal(parsed.returned, result.returned)
  assert.equal(parsed.omitted, result.omitted)
  assert.equal(parsed.truncated, true)
  assert.match(parsed.hint, /exact tool name|smaller top_k/i)
  assert.equal(parsed.hits[0].name.startsWith('candidate_budget_tool_'), true)
  assert.ok(parsed.hits[0].description && parsed.hits[0].description.length > 0,
    'returned hits must retain complete descriptions')
  assert.equal(parsed.hits[0].parameters.type, 'object', 'returned hits must retain their full parameter schema')
  assert.equal(parsed.hits.every((hit) => hit.parameters_omitted === undefined && hit.parameters !== undefined), true)
  assert.equal(parsed.hits.every((hit) => Object.keys(hit).length === 1 && hit.name), false)
  ctx.effectDisposers[0]()
})

test('single oversized hit is returned complete with an explicit over-budget marker, never truncated', async () => {
  const session = { id: 'session-oversized', snapshotEvents: () => [], requestContext: () => ({ contextWindow: 128000 }) }
  const ctx = makeFakeCtx([toolDefinition('candidate_oversized', {
    description: 'Oversized complete description ' + 'segment '.repeat(120),
    parameters: { type: 'object', additionalProperties: false, properties: { payload: { type: 'string', description: 'Full payload schema' } } },
  })])
  const apply = createToolSearchApply({
    defineTool: (options) => options,
    appendPluginRecord: () => 1,
  })
  await apply(ctx, { enabled: true, minTools: 1, maxResultChars: 400 })
  const tool = ctx.toolsMap.get(SEARCH_TOOLS_NAME)
  const result = await tool.execute({ query: 'candidate_oversized', top_k: 1 }, { agent: { session }, callId: 'oversized-call' })
  const parsed = JSON.parse(result.text)
  assert.equal(parsed.returned, 1)
  assert.equal(parsed.budget_exceeded, true)
  assert.equal(parsed.budget_chars, 400)
  assert.ok(parsed.budget_hit_chars > 400)
  assert.equal(parsed.hits[0].description.includes('segment segment segment'), true)
  assert.equal(parsed.hits[0].parameters.properties.payload.description, 'Full payload schema')
  assert.equal(parsed.hits[0].parameters_omitted, undefined)
  ctx.effectDisposers[0]()
})
