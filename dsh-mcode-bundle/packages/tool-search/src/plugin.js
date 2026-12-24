/**
 * Pure plugin runtime for dsh-plugin-tool-search.
 *
 * The dsh-facing index.js injects defineTool and appendPluginRecord so the
 * runtime can be unit-tested without resolving peer dsh packages.
 *
 * dsh 0.4 seams used here:
 * - `ctx.sessionProjections.register()` returns an awaitable handle whose
 *   `stateOf(session)` is the synchronous activation-state read and whose
 *   `dispose()` is awaited before the plugin's synchronous cleanup finishes.
 * - `systemPrompt.section()` receives `assembly.toolStep` (the step whose
 *   declarations are being assembled) and `assembly.session`; the deferred
 *   catalog is generated for that step's session window.
 */

import { appendFileSync } from 'node:fs'
import {
  buildSearchIndex,
  resolveTopK,
  DEFAULT_MAX_SCHEMA_TEXT_LEN,
} from './search-index.js'
import {
  buildToolActivationPayload,
  createToolActivationProjectionDefinition,
  readActiveToolNames,
  TOOL_ACTIVATION_EVENT,
  TOOL_ACTIVATION_PROJECTION_KEY,
  TOOL_ACTIVATION_RECORD,
} from './activation-state.js'
import {
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  DEFAULT_DEFER_BUDGET_TOKENS,
  DEFAULT_MAX_INLINE_CONFIGURED_TOOLS,
  DEFAULT_MIN_DEFER_COUNT,
  DEFAULT_MIN_TOOL_COUNT,
  DEFAULT_SCHEMA_WINDOW_RATIO,
  evaluateToolSearchNeed,
} from './threshold.js'
import {
  selectDeferCandidates,
} from './view-policy.js'
import {
  DEFAULT_CATALOG_BUDGET_TOKENS,
  renderDeferredToolCatalog,
} from './catalog.js'
import {
  continueSessionToolWindow,
  createSessionToolWindow,
  projectSessionWindowView,
  toolSearchWindowFingerprint,
  windowCatalogDefinitions,
} from './window.js'
import {
  TOOL_VIEW_PROVIDER_PRIORITY,
  TOOL_VIEW_SERVICE,
  ToolView,
} from './tool-view.js'

export const name = 'dsh-plugin-tool-search'
export const inject = ['tools', 'sessionProjections']
export const SEARCH_TOOLS_NAME = 'search_tools'

const ACTIVATION_NOTE =
  'Hits are activated for the next run_code call in this turn; call them inside run_code as await tools.<name>(args) ' +
  '(quote exotic names such as "my-tool": tools["my-tool"](args)). Native tools listed in run_code stay callable.'

export const TOOL_CATALOG_SECTION_NAME = 'deferred-tool-catalog'
export const TOOL_CATALOG_SECTION_ORDER = 890

export function normalizeConfig(config = {}) {
  const natural = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
  const rawThreshold = config?.thresholdPct ?? config?.schemaWindowRatio
  const thresholdPct = typeof rawThreshold === 'number' && Number.isFinite(rawThreshold) && rawThreshold >= 0
    ? rawThreshold
    : DEFAULT_SCHEMA_WINDOW_RATIO
  const topKDefault = natural(config?.topKDefault, 5) || 5
  const topKMaxRaw = natural(config?.topKMax, 20) || 20
  const configuredMinTools = natural(config?.minTools, DEFAULT_MIN_TOOL_COUNT)
  const maxInlineTools = natural(config?.maxInlineTools, configuredMinTools || DEFAULT_MAX_INLINE_CONFIGURED_TOOLS)
  const minDeferCount = natural(config?.minDeferCount, DEFAULT_MIN_DEFER_COUNT)
  const deferBudgetTokens = config?.deferBudgetTokens === 0
    ? 0
    : natural(config?.deferBudgetTokens, DEFAULT_DEFER_BUDGET_TOKENS)
  const catalogBudgetTokens = Number.isSafeInteger(config?.catalogBudgetTokens) && config.catalogBudgetTokens >= 0
    ? config.catalogBudgetTokens
    : DEFAULT_CATALOG_BUDGET_TOKENS
  return {
    enabled: config?.enabled !== false,
    probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '',
    minTools: maxInlineTools,
    maxInlineTools,
    minDeferCount,
    schemaWindowRatio: thresholdPct,
    thresholdPct,
    deferBudgetTokens,
    contextWindowFallback: natural(config?.contextWindowFallback, DEFAULT_CONTEXT_WINDOW_FALLBACK) || DEFAULT_CONTEXT_WINDOW_FALLBACK,
    topKDefault,
    topKMax: Math.max(topKDefault, topKMaxRaw),
    maxSchemaTextLen: natural(config?.maxSchemaTextLen, DEFAULT_MAX_SCHEMA_TEXT_LEN) || DEFAULT_MAX_SCHEMA_TEXT_LEN,
    maxResultChars: natural(config?.maxResultChars, 16384) || 16384,
    catalog: config?.catalog !== false,
    catalogBudgetTokens,
  }
}

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification probes are diagnostic only.
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function turnKeyFromBoundary(ctx, session) {
  const boundary = ctx.get('agents')?.turnBoundaryOf?.(session)
  if (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined) {
    return boundary.openTurnStartSeq
  }
  const events = session?.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') return events[index].seq
  }
  if (boundary?.lastTurn !== undefined) return 'turn:' + String(boundary.lastTurn)
  return null
}

function validDefinitions(definitions) {
  if (!Array.isArray(definitions)) return []
  return definitions.filter((definition) => definition !== null && typeof definition === 'object'
    && typeof definition.name === 'string')
}

function resolveContextWindow(session, scope, cfg) {
  const candidates = []
  try {
    if (typeof session?.requestContext === 'function') candidates.push(session.requestContext()?.contextWindow)
  } catch {
    // Context resolution is best-effort; fall back to configured capacity.
  }
  try {
    const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    candidates.push(header?.contextWindow, header?.config?.contextWindow)
  } catch {
    // Ignore header shapes that do not carry context capacity.
  }
  candidates.push(scope?.options?.contextWindow)
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) return candidate
  }
  return cfg.contextWindowFallback
}

function modelKeyFrom(session, scope, context) {
  if (typeof context?.modelKey === 'string' && context.modelKey.length > 0) return context.modelKey
  try {
    const header = typeof session?.requestHeader === 'function' ? session.requestHeader() : undefined
    const config = header?.config
    if (typeof config?.provider === 'string' && config.provider !== ''
      && typeof config?.model === 'string' && config.model !== '') {
      return config.provider + '/' + config.model
    }
  } catch {
    // Best effort; an unknown model key never resets the window by itself.
  }
  const selection = scope?.modelSelection ?? scope?.options
  if (typeof selection?.provider === 'string' && selection.provider !== ''
    && typeof selection?.model === 'string' && selection.model !== '') {
    return selection.provider + '/' + selection.model
  }
  return null
}

function catalogDefinitions(definitions) {
  return selectDeferCandidates(definitions)
}

function scopeSession(scope) {
  if (scope === null || typeof scope !== 'object') return { session: undefined, sessionId: undefined }
  // dsh 0.4 assemblies carry `session` directly; an Agent scope still carries
  // `agent.session`. A bare Session (id, no session property) is also accepted.
  const direct = scope.session === undefined && scope.id !== undefined
  const session = scope.session ?? (direct ? scope : undefined)
  const sessionId = session?.id !== undefined
    ? String(session.id)
    : scope.id !== undefined && scope.session === undefined ? String(scope.id) : undefined
  return { session, sessionId }
}

function windowFingerprintOptions(cfg) {
  return {
    thresholdPct: cfg.thresholdPct,
    deferBudgetTokens: cfg.deferBudgetTokens,
    maxInlineTools: cfg.maxInlineTools,
    minDeferCount: cfg.minDeferCount,
    maxSchemaTextLen: cfg.maxSchemaTextLen,
    catalog: cfg.catalog,
    catalogBudgetTokens: cfg.catalogBudgetTokens,
  }
}

function createSearchTool(options) {
  const { cfg, ctx, catalogBySession, pendingByCallId, writeProbe: probe, defineTool } = options
  return defineTool({
    name: SEARCH_TOOLS_NAME,
    description: 'Search the deferred candidate tool catalog by keyword or regex; call this gateway directly as a top-level control tool. ' +
      'Ordinary native tools stay inline in run_code, while matched deferred plugin hits are activated for the next model step in this turn ' +
      'and then appear in the next run_code view. Use exact names from the deferred-tool catalog first when known, or query keywords ' +
      '(tool name/description/parameters) and/or a case-insensitive regex, with optional top_k.',
    parameters: {
      query: {
        type: 'string',
        description: 'Keyword search over tool name, description and parameters. Optional when regex is provided.',
      },
      regex: {
        type: 'string',
        description: 'Case-insensitive regex filter over tool name, description and parameters. Optional when query is provided.',
      },
      top_k: {
        type: 'integer',
        description: 'Maximum hits to return (default ' + String(cfg.topKDefault) + ', max ' + String(cfg.topKMax) + ').',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          hits: { type: 'array', required: true, items: { type: 'string' } },
          total: { type: 'number', required: true },
          returned: { type: 'number', required: true },
          omitted: { type: 'number', required: true },
          activatedForNextStep: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args, exec) {
      const query = typeof args?.query === 'string' ? args.query.trim() : ''
      const regex = typeof args?.regex === 'string' ? args.regex.trim() : ''
      if (query === '' && regex === '') {
        throw new Error('search_tools requires at least one of query or regex')
      }
      if (regex !== '') {
        try {
          new RegExp(regex, 'i')
        } catch (error) {
          throw new Error('Invalid regex: ' + errorMessage(error))
        }
      }
      const session = exec?.agent?.session
      const sessionId = session?.id === undefined ? null : String(session.id)
      let catalog = sessionId === null ? undefined : catalogBySession.get(sessionId)
      if (catalog === undefined && sessionId !== null) {
        const visible = validDefinitions(ctx.get('tools')?.getAll?.(exec.agent) ?? [])
        const searchable = catalogDefinitions(visible)
        catalog = {
          definitions: visible,
          index: buildSearchIndex(searchable, { maxSchemaTextLen: cfg.maxSchemaTextLen }),
          turnKey: turnKeyFromBoundary(ctx, session),
        }
        catalogBySession.set(sessionId, catalog)
      }
      const topK = resolveTopK(args?.top_k, { default: cfg.topKDefault, max: cfg.topKMax })
      const matches = catalog?.index?.search({ query, regex, topK }) ?? []
      const hitValues = matches.map(({ item, score }) => ({
        name: item.name,
        description: item.description,
        parameters: item.parameters,
        score: Math.round(score * 1000) / 1000,
      }))
      const total = hitValues.length
      const buildText = (hits, omitted) => JSON.stringify({
        hits,
        total,
        returned: hits.length,
        omitted,
        ...(omitted > 0
          ? {
              truncated: true,
              hint: 'Additional matches were omitted to fit the result budget; search an exact tool name, narrow the query, or use a smaller top_k to load complete definitions.',
            }
          : {}),
        activation: ACTIVATION_NOTE,
      })
      // Strict information policy: every returned hit always keeps its complete
      // description and full parameter schema. The budget controls how many
      // complete hits are returned; it never truncates a hit's description or
      // drops its parameters. The top-scored hit is always returned in full even
      // when it alone exceeds the budget, with an explicit over-budget marker.
      const keptHits = []
      let text = buildText([], total)
      for (const hit of hitValues) {
        const candidateText = buildText([...keptHits, hit], total - keptHits.length - 1)
        if (candidateText.length > cfg.maxResultChars) {
          if (keptHits.length > 0) break
          keptHits.push(hit)
          text = buildText(keptHits, total - 1)
          const parsed = JSON.parse(text)
          parsed.budget_exceeded = true
          parsed.budget_chars = cfg.maxResultChars
          parsed.budget_hit_chars = candidateText.length
          text = JSON.stringify(parsed)
          break
        }
        keptHits.push(hit)
        text = candidateText
      }
      if (keptHits.length === 0) {
        const omitted = total > 0 ? total : 0
        text = buildText([], omitted)
      }
      const names = keptHits.map((hit) => hit.name)
      const omitted = Math.max(0, total - keptHits.length)
      if (session !== undefined && names.length > 0) {
        const callId = String(exec?.callId ?? '')
        pendingByCallId.set(callId, {
          session,
          callId,
          added: names,
          turnKey: turnKeyFromBoundary(ctx, session),
          query,
          regex,
          total,
          returned: names.length,
        })
      }
      probe({
        event: 'search-result',
        sessionId,
        callId: String(exec?.callId ?? ''),
        query,
        regex,
        total,
        returned: names.length,
        omitted,
        hits: names,
      })
      return {
        text,
        hits: names,
        total,
        returned: names.length,
        omitted,
        activatedForNextStep: names.length > 0,
      }
    },
  })
}

/**
 * Build the plugin apply function from the two dsh runtime dependencies that
 * cannot be resolved by pure unit tests.
 * @param {{ defineTool: Function, appendPluginRecord: Function }} deps
 */
export function createToolSearchApply(deps) {
  if (typeof deps?.defineTool !== 'function') throw new TypeError('defineTool dependency is required')
  if (typeof deps?.appendPluginRecord !== 'function') throw new TypeError('appendPluginRecord dependency is required')
  const { defineTool, appendPluginRecord } = deps

  return async function apply(ctx, config = {}) {
    const cfg = normalizeConfig(config)
    const probe = (record) => writeProbe(cfg.probeFile, record)
    probe({
      event: 'apply',
      enabled: cfg.enabled,
      minTools: cfg.minTools,
      maxInlineTools: cfg.maxInlineTools,
      minDeferCount: cfg.minDeferCount,
      schemaWindowRatio: cfg.schemaWindowRatio,
      thresholdPct: cfg.thresholdPct,
      deferBudgetTokens: cfg.deferBudgetTokens,
      catalog: cfg.catalog,
      catalogBudgetTokens: cfg.catalogBudgetTokens,
    })

    if (!cfg.enabled) {
      ctx.effect(function* () {
        yield () => {
          probe({ event: 'dispose', enabled: false, remainingCatalogs: 0, remainingPending: 0, remainingWindows: 0 })
        }
      }, 'dsh-plugin-tool-search disabled effects')
      return
    }

    const service = new ToolView()
    // dsh 0.4: registration is awaitable and yields a ProjectionHandle with
    // stateOf(session) and dispose(): Promise<void>. Await before publishing
    // search results or readers.
    const projectionHandle = await ctx.sessionProjections.register(createToolActivationProjectionDefinition())
    const catalogBySession = new Map()
    const pendingByCallId = new Map()
    const windowsBySession = new Map()
    let disposed = false

    const providerTransform = (definitions, context = {}) => {
      const raw = validDefinitions(definitions)
      const scoped = scopeSession(context.scope)
      const session = context.session ?? scoped.session
      const sessionId = context.sessionId
        ?? (session?.id === undefined ? scoped.sessionId : String(session.id))
      if (sessionId === undefined) return raw
      const searchable = catalogDefinitions(raw)
      catalogBySession.set(sessionId, {
        definitions: raw,
        index: buildSearchIndex(searchable, { maxSchemaTextLen: cfg.maxSchemaTextLen }),
        turnKey: context.turnKey ?? null,
      })
      const contextWindow = resolveContextWindow(session, context.scope, cfg)
      const need = evaluateToolSearchNeed({
        definitions: raw,
        contextWindow,
        thresholdPct: cfg.thresholdPct,
        schemaWindowRatio: cfg.schemaWindowRatio,
        deferBudgetTokens: cfg.deferBudgetTokens,
        maxInlineTools: cfg.maxInlineTools,
        minToolCount: cfg.minTools,
        minDeferCount: cfg.minDeferCount,
      })
      const modelKey = modelKeyFrom(session, context.scope, context)
      const fingerprint = toolSearchWindowFingerprint(windowFingerprintOptions(cfg), modelKey, true)
      // 0.4: read the awaited projection handle's synchronous state first; event
      // reconstruction stays as a fallback for lightweight Session doubles.
      const active = new Set(readActiveToolNames(projectionHandle, session))

      let window = windowsBySession.get(sessionId)
      let windowEvent = 'continued'
      let windowReset = null
      let resetTools = []
      if (window !== undefined) {
        const continued = continueSessionToolWindow(window, { fingerprint, definitions: raw })
        if (continued.reset !== undefined) {
          windowReset = continued.reset.reason
          resetTools = continued.reset.tools ?? []
          windowsBySession.delete(sessionId)
          window = undefined
          probe({ event: 'window-reset', sessionId, reason: windowReset, tools: resetTools })
        }
      }
      if (window === undefined) {
        if (!need.triggered) return raw
        window = createSessionToolWindow({ fingerprint, definitions: raw })
        windowsBySession.set(sessionId, window)
        windowEvent = windowReset === null ? 'started' : 'reset'
        probe({
          event: 'window-started',
          sessionId,
          turnKey: context.turnKey ?? null,
          modelKey,
          candidateCount: need.candidateCount,
          deferredCount: window.deferred.size,
          inlineOrder: window.inlineOrder,
          reason: windowReset === null ? need.reason : windowReset,
        })
      }
      const selected = projectSessionWindowView({
        window,
        definitions: raw,
        activeNames: active,
        gatewayName: SEARCH_TOOLS_NAME,
      })
      probe({
        event: 'view-transform',
        sessionId,
        turnKey: typeof context.turnKey === 'number' ? context.turnKey : context.turnKey === null || context.turnKey === undefined ? null : String(context.turnKey),
        windowEvent,
        windowReset,
        modelKey,
        toolCount: raw.length,
        candidateCount: need.candidateCount,
        deferredCount: window.deferred.size,
        activeCount: active.size,
        selectedCount: selected.length,
        triggeredBy: need.reason,
        schemaTokens: need.schemaTokens,
        estTokens: need.estTokens,
        thresholdTokens: need.thresholdTokens,
        budgetTokens: need.budgetTokens,
        contextWindow: need.contextWindow,
        selectedTools: selected.map((definition) => definition.name).sort(),
      })
      return selected
    }

    const searchTool = createSearchTool({
      cfg,
      ctx,
      catalogBySession,
      pendingByCallId,
      projectionHandle,
      writeProbe: probe,
      defineTool,
    })

    ctx.effect(function* () {
      yield service.registerProvider({
        id: 'tool-search',
        priority: TOOL_VIEW_PROVIDER_PRIORITY.toolSearch,
        transform: providerTransform,
      })
      yield ctx.provide(TOOL_VIEW_SERVICE, service)
      yield ctx.tools.register(searchTool)
      const systemPrompt = ctx.get('systemPrompt')
      if (cfg.catalog && systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
        yield systemPrompt.section({
          name: TOOL_CATALOG_SECTION_NAME,
          order: TOOL_CATALOG_SECTION_ORDER,
          interpolate: false,
          text: (assembly) => {
            // 0.4 AssembleContext carries `session` and `toolStep` directly;
            // the scope/agent fallbacks keep diagnostic and older assemblies working.
            const { sessionId } = scopeSession(assembly?.session ?? assembly?.scope ?? assembly?.agent)
            if (sessionId === undefined) return ''
            const window = windowsBySession.get(sessionId)
            const entries = windowCatalogDefinitions(window)
            if (entries.length === 0) return ''
            return renderDeferredToolCatalog(entries, {
              callForm: 'ptc',
              budgetTokens: cfg.catalogBudgetTokens,
              searchToolName: SEARCH_TOOLS_NAME,
            })
          },
        })
      }
      yield ctx.on('tools/post-execute', async (exec, _result, next) => {
        let decision
        try {
          decision = await next()
        } finally {
          const callId = String(exec?.callId ?? '')
          const stage = pendingByCallId.get(callId)
          if (stage !== undefined) {
            pendingByCallId.delete(callId)
            const session = stage.session ?? exec?.agent?.session
            if (session !== undefined) {
              const sessionId = session.id === undefined ? null : String(session.id)
              const activeBefore = readActiveToolNames(projectionHandle, session)
              const payload = buildToolActivationPayload({
                callId: stage.callId,
                previousActiveTools: activeBefore,
                added: stage.added,
                turnKey: stage.turnKey,
                query: stage.query,
                regex: stage.regex,
                total: stage.total,
                returned: stage.returned,
              })
              if (payload.added.length === 0) {
                probe({
                  event: 'activation-noop',
                  sessionId,
                  callId: stage.callId,
                  activeTools: payload.activeTools,
                })
              } else {
                try {
                  const seq = appendPluginRecord(session, TOOL_ACTIVATION_RECORD, payload)
                  probe({
                    event: 'activation-persisted',
                    sessionId,
                    callId: stage.callId,
                    recordType: TOOL_ACTIVATION_RECORD,
                    logicalEvent: TOOL_ACTIVATION_EVENT,
                    projectionKey: TOOL_ACTIVATION_PROJECTION_KEY,
                    recordSeq: seq,
                    activeTools: payload.activeTools,
                    added: payload.added,
                    turnKey: stage.turnKey,
                    search: payload.search ?? null,
                  })
                } catch (error) {
                  probe({
                    event: 'activation-persist-failed',
                    sessionId,
                    callId: stage.callId,
                    reason: errorMessage(error),
                  })
                }
              }
            }
          }
        }
        return decision
      })
      yield ctx.on('session/event', (session, event) => {
        if (session?.id === undefined) return
        const sessionId = String(session.id)
        if (event?.type === 'compaction/end') {
          if (event.data?.error === undefined && windowsBySession.delete(sessionId)) {
            probe({ event: 'window-reset', sessionId, reason: 'compaction' })
          }
          return
        }
        if (event?.type === 'session/end-seed' && windowsBySession.delete(sessionId)) {
          probe({ event: 'window-reset', sessionId, reason: 'branch-switch' })
        }
      })
      yield ctx.on('session/disposed', (session) => {
        if (session?.id === undefined) return
        const sessionId = String(session.id)
        catalogBySession.delete(sessionId)
        windowsBySession.delete(sessionId)
        for (const [callId, stage] of [...pendingByCallId]) {
          if (stage.session?.id !== undefined && String(stage.session.id) === sessionId) pendingByCallId.delete(callId)
        }
      })
      yield async () => {
        // dsh 0.4 ProjectionHandle.dispose() returns Promise<void>; await it so
        // the projection registration is released before the fiber teardown ends.
        try {
          await projectionHandle.dispose()
        } catch (error) {
          probe({ event: 'projection-dispose-error', reason: errorMessage(error) })
        }
      }
      yield () => {
        if (disposed) return
        disposed = true
        const providersBefore = service.providerCount
        service.dispose()
        const catalogsBefore = catalogBySession.size
        const windowsBefore = windowsBySession.size
        catalogBySession.clear()
        pendingByCallId.clear()
        windowsBySession.clear()
        probe({
          event: 'dispose',
          providersBefore,
          remainingProviders: service.providerCount,
          catalogsBefore,
          remainingCatalogs: catalogBySession.size,
          windowsBefore,
          remainingWindows: windowsBySession.size,
          remainingPending: pendingByCallId.size,
        })
      }
    }, 'dsh-plugin-tool-search reversible effects')
  }
}
