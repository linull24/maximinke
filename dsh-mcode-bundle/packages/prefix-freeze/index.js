/**
 * dsh-plugin-prefix-freeze — Session/segment-scoped capability pinning.
 *
 * Provides the lightweight Cordis service `prefixFreeze` holding
 * Map<sessionId, FrozenSnapshot>. At the first `agent/pre-step` of a session
 * segment, the plugin snapshots the assembled System Prompt presentation and
 * the visible tool set, restricts the Agent's inherited tools to that frozen
 * set, and pins the sampling controls seen by `agent/request`. The snapshot
 * stays stable across later Turns of the same segment (upstream's cache layout:
 * the system prompt and tool definitions stay byte-identical until a refresh
 * boundary). Refresh boundaries are a committed compaction (`compaction/end`
 * without error), a branch/seed switch (`session/end-seed`), model selection
 * change (`model/selection` or a changed pre-step model selection), and
 * `session/disposed` clears the session state.
 *
 * Tool freezing uses dsh's official scoped `agent.ctx.tools.restrict({ allow })`
 * seam. The reserved PTC transport name `run_code` is never placed in the
 * allow list (dsh rejects it). Names dsh's restrict() validation reports as
 * not in the inherited scope (its exact 0.4 wording is
 * `names unknown inherited tool(s) ...; known inherited tools: ...`; 0.3
 * used `global`) are scope-local control/host tools exempt from restrictions;
 * they are removed from the retry allow list with an explicit
 * `restrict-filtered` diagnostic listing every removed name and the dsh
 * known set, so the restriction actually takes effect without bypassing
 * permissions and sandboxing.
 * An allow list that filters down to empty is not sent to dsh (0.4 rejects
 * empty filters); the restriction stays unapplied while the frozen host view
 * still pins the model-visible tool set.
 * dsh 0.4 AssembleContext also carries the step's `modelSelection`; the first
 * presentation capture passes it through to `systemPrompt.assemble()`.
 */

import { appendFileSync } from 'node:fs'
import { clonePresentation, FrozenTurnSnapshotStore } from './src/store.js'

export const name = 'dsh-plugin-prefix-freeze'
export const inject = ['tools']

const SERVICE_KEY = 'prefixFreeze'
export const RESERVED_RUN_CODE_NAME = 'run_code'

function normalizeConfig(config = {}) {
  return {
    enabled: config?.enabled !== false,
    probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '',
  }
}

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification diagnostics are best-effort.
  }
}

function turnKeyFromBoundary(ctx, session) {
  const boundary = ctx.get('agents')?.turnBoundaryOf?.(session)
  if (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined) {
    return boundary.openTurnStartSeq
  }
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index].type === 'turn/start') return events[index].seq
  }
  if (boundary?.lastTurn !== undefined) return 'turn:' + String(boundary.lastTurn)
  return null
}

function modelKeyOf(selection, session) {
  const config = selection ?? session?.requestHeader?.()?.config
  if (typeof config?.provider === 'string' && config.provider !== ''
    && typeof config?.model === 'string' && config.model !== '') {
    return config.provider + '/' + config.model
  }
  return undefined
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Build the allow mask dsh's restrict accepts: unique names, never reserved run_code. */
export function buildRestrictAllow(capturedNames) {
  const allow = []
  const seen = new Set()
  for (const name of capturedNames ?? []) {
    if (typeof name !== 'string' || name.length === 0) continue
    if (name === RESERVED_RUN_CODE_NAME) continue
    if (seen.has(name)) continue
    seen.add(name)
    allow.push(name)
  }
  return allow
}

/**
 * Extract the names dsh tools.restrict() validation reports as outside the
 * inherited scope. Accepts both 0.4 wording (`unknown inherited tool(s)`) and
 * 0.3 wording (`unknown global tool(s)`); returns [] for any other error.
 */
export function parseUnknownGlobalTools(error) {
  const message = errorText(error)
  const match = /names unknown (?:global|inherited) tools? (.+?); known (?:global|inherited) tools:/u.exec(message)
  if (!match) return []
  const names = []
  for (const quoted of match[1].matchAll(/"([^"]+)"/gu)) names.push(quoted[1])
  return names
}

/**
 * Parse both the filtered names and the dsh-reported known set from a
 * tools.restrict() scope-validation error, for actionable diagnostics.
 * @returns {{ filteredNames: string[], knownNames: string[] } | undefined}
 */
export function parseRestrictScopeError(error) {
  const message = errorText(error)
  const match = /names unknown (?:global|inherited) tools? (.+?); known (?:global|inherited) tools: (.+)$/u.exec(message)
  if (!match) return undefined
  const filteredNames = []
  for (const quoted of match[1].matchAll(/"([^"]+)"/gu)) filteredNames.push(quoted[1])
  const knownNames = match[2].split(',').map((name) => name.trim()).filter((name) => name.length > 0 && name !== '(none)')
  return { filteredNames, knownNames }
}

/**
 * Apply the official dsh tool restriction while filtering reserved and
 * scope-local names that dsh's restrict validation rejects.
 * @returns {{ disposer?: Function, allow: string[], error?: string, filtered: boolean, scopeError?: { removed: string[], known: string[] } }}
 */
export function applyToolRestriction(agentTools, capturedNames) {
  let allow = buildRestrictAllow(capturedNames)
  let filtered = false
  let lastScopeError
  if (typeof agentTools?.restrict !== 'function') {
    return { allow, error: 'tools.restrict is unavailable', filtered }
  }
  if (allow.length === 0) {
    return { allow, filtered: true, skipped: 'empty-allow' }
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const disposer = agentTools.restrict({ allow: [...allow] })
      return { disposer, allow, filtered, ...(lastScopeError === undefined ? {} : { scopeError: lastScopeError }) }
    } catch (error) {
      const scopeError = parseRestrictScopeError(error)
      if (scopeError === undefined || scopeError.filteredNames.length === 0) {
        return { allow, error: errorText(error), filtered }
      }
      const filteredSet = new Set(scopeError.filteredNames)
      const removed = allow.filter((name) => filteredSet.has(name))
      const next = allow.filter((name) => !filteredSet.has(name))
      if (next.length === allow.length) return { allow, error: errorText(error), filtered }
      allow = next
      filtered = true
      lastScopeError = { removed, known: scopeError.knownNames }
    }
  }
  return { allow, error: 'tools.restrict validation attempts exhausted', filtered }
}

/**
 * Lightweight Cordis service exposed as `prefixFreeze`.
 */
export class PrefixFreeze {
  constructor() {
    this.store = new FrozenTurnSnapshotStore()
  }

  /**
   * Read the frozen snapshot for one session.
   * @param {string} sessionId
   */
  getSnapshot(sessionId) {
    return this.store.get(String(sessionId))
  }

  /** Number of currently frozen sessions. */
  get snapshotCount() {
    return this.store.size
  }

  /** Session ids currently held in the snapshot Map. */
  sessionIds() {
    return [...this.store.snapshots.keys()]
  }
}

function captureTools(ctx, agent) {
  const tools = ctx.get('tools')
  const candidates = []
  const collected = tools?.getAll?.(agent)
  if (Array.isArray(collected)) candidates.push(...collected)
  const declared = tools?.definitions?.(agent)
  if (Array.isArray(declared)) candidates.push(...declared)
  const schemas = tools?.schemas?.(agent)
  if (Array.isArray(schemas)) candidates.push(...schemas)
  const byName = new Map()
  for (const definition of candidates) {
    if (typeof definition?.name !== 'string' || definition.name.length === 0) continue
    if (byName.has(definition.name)) continue
    byName.set(definition.name, definition)
  }
  const names = []
  const definitions = []
  for (const [toolName, definition] of byName) {
    names.push(toolName)
    definitions.push({
      name: toolName,
      description: definition.description ?? '',
      parameters: structuredClone(definition.parameters ?? {}),
    })
  }
  return { names, schemas: definitions }
}

function releaseSnapshot(store, sessionId, probeFile, reason) {
  const snapshot = store.release(sessionId)
  if (snapshot !== undefined) {
    writeProbe(probeFile, {
      event: 'release',
      reason,
      sessionId,
      turn: snapshot.turn,
      turnKey: snapshot.turnKey,
      modelKey: snapshot.modelKey ?? null,
      toolCount: snapshot.tools.length,
    })
  }
  return snapshot
}

async function capturePendingPresentation(ctx, session, agent, signal, probeFile, modelSelection) {
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt === undefined) return null
  try {
    const assembly = await systemPrompt.assemble({
      agent,
      session,
      scope: agent,
      ...(signal === undefined ? {} : { signal }),
      // dsh 0.4 keeps the captured step selection on AssembleContext so the
      // presentation matches the loop's own assembly for this step.
      ...(modelSelection === undefined ? {} : { modelSelection }),
    })
    return clonePresentation(assembly)
  } catch (error) {
    writeProbe(probeFile, { event: 'presentation-capture-failed', sessionId: String(session.id), reason: errorText(error) })
    return null
  }
}

/**
 * Mount the prefix-freeze guard.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin config.
 */
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const service = new PrefixFreeze()
  const store = service.store
  const pendingPresentations = new Map()
  let disposed = false

  /** Release any stored restriction for the session and clear pending presentation. */
  const clearSession = (sessionId, reason) => {
    pendingPresentations.delete(sessionId)
    return releaseSnapshot(store, sessionId, cfg.probeFile, reason)
  }

  /** Ensure one segment snapshot exists for the session at its first pre-step. */
  const freezeSession = async (payload) => {
    const { agent, signal } = payload
    const session = agent.session
    const sessionId = String(session.id)
    if (ctx.get('tools') === undefined) return
    const modelKey = modelKeyOf(payload.modelSelection, session)
    const existing = store.get(sessionId)
    if (existing !== undefined) {
      if (modelKey !== undefined && existing.modelKey !== undefined && modelKey !== existing.modelKey) {
        clearSession(sessionId, 'model-changed')
      } else {
        return existing
      }
    }

    const pending = pendingPresentations.get(sessionId)
    let presentation = pending !== undefined ? pending : null
    if (presentation === null) {
      presentation = await capturePendingPresentation(ctx, session, agent, signal, cfg.probeFile, payload.modelSelection)
    }
    pendingPresentations.delete(sessionId)

    const turnKey = turnKeyFromBoundary(ctx, session)
    const capturedTools = captureTools(ctx, agent)
    const agentTools = agent.ctx?.tools ?? ctx.get('tools')
    // Prefix-freeze must pin the inherited capability universe, not only the
    // host view's top-level entries. Under a PTC host registry getAll(agent)
    // lists just run_code and top-level controls, while the child tools live
    // in the underlying root; freezing to getAll alone restricts those children
    // away (unknown tool on nested dispatch, collapsed run_code view). dsh's
    // tools.names(agent).restrictable is the authoritative inherited set.
    let inheritedNames = []
    if (typeof agentTools?.names === 'function') {
      try {
        const info = agentTools.names(agent)
        if (info?.restrictable instanceof Set) inheritedNames = [...info.restrictable]
        else if (Array.isArray(info?.restrictable)) inheritedNames = [...info.restrictable]
      } catch (error) {
        writeProbe(cfg.probeFile, {
          event: 'names-read-failed',
          sessionId,
          turn: payload.turn,
          reason: errorText(error),
        })
      }
    }
    const restriction = applyToolRestriction(agentTools, [...capturedTools.names, ...inheritedNames])
    const restrictError = restriction.error
    if (restriction.scopeError !== undefined) {
      writeProbe(cfg.probeFile, {
        event: 'restrict-filtered',
        sessionId,
        turn: payload.turn,
        removed: restriction.scopeError.removed,
        known: restriction.scopeError.known,
        allow: restriction.allow,
      })
    }
    if (restrictError !== undefined) {
      writeProbe(cfg.probeFile, {
        event: 'restrict-failed',
        sessionId,
        turn: payload.turn,
        reason: restrictError,
        allow: restriction.allow,
      })
    }
    let released = false
    const snapshot = {
      sessionId,
      turn: payload.turn,
      turnKey,
      openTurnStartSeq: typeof turnKey === 'number' ? turnKey : null,
      modelKey,
      tools: capturedTools.schemas,
      toolNames: capturedTools.names,
      presentation: presentation ?? { sections: [], contexts: [], variables: {} },
      requestControls: undefined,
      restrictAllow: restriction.allow,
      release() {
        if (released) return
        released = true
        try {
          restriction.disposer?.()
        } catch {
          // Cordis disposal is idempotent; retain the first outcome.
        }
      },
    }
    store.set(sessionId, snapshot)
    writeProbe(cfg.probeFile, {
      event: 'snapshot',
      sessionId,
      turn: payload.turn,
      turnKey,
      modelKey: modelKey ?? null,
      scope: 'session-segment',
      toolCount: snapshot.tools.length,
      toolNames: snapshot.toolNames,
      sectionCount: snapshot.presentation.sections.length,
      contextCount: snapshot.presentation.contexts.length,
      restrictAllow: restriction.allow,
      restrictFiltered: restriction.filtered,
      restrictError: restrictError ?? null,
    })
    return snapshot
  }

  ctx.effect(function* () {
    yield ctx.provide(SERVICE_KEY, service)
    yield ctx.on('system-prompt/assemble', async (assembly, context, next) => {
      const session = context?.session
      const agent = context?.agent ?? context?.scope
      if (!cfg.enabled || session === undefined || agent === undefined || session?.id === undefined) {
        return next()
      }
      const sessionId = String(session.id)
      const frozen = store.get(sessionId)
      if (frozen !== undefined) {
        return clonePresentation(frozen.presentation)
      }
      const pending = pendingPresentations.get(sessionId)
      if (pending !== undefined) {
        return clonePresentation(pending)
      }
      const transformed = await next()
      const presentation = clonePresentation(transformed)
      pendingPresentations.set(sessionId, presentation)
      return transformed
    })

    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (cfg.enabled && payload?.signal?.aborted !== true) {
        try {
          await freezeSession(payload)
        } catch (error) {
          writeProbe(cfg.probeFile, {
            event: 'snapshot-failed',
            sessionId: String(payload?.agent?.session?.id ?? ''),
            turn: payload?.turn,
            reason: errorText(error),
          })
        }
      }
      return next()
    })

    yield ctx.on('agent/request', async (payload, next) => {
      const forwarded = await next()
      if (!cfg.enabled) return forwarded
      const sessionId = String(payload?.agent?.session?.id ?? '')
      const snapshot = store.get(sessionId)
      if (snapshot === undefined) return forwarded
      if (snapshot.requestControls === undefined) {
        snapshot.requestControls = {
          maxTokens: forwarded.maxTokens,
          temperature: forwarded.temperature,
          stop: forwarded.stop === undefined ? undefined : [...forwarded.stop],
        }
        writeProbe(cfg.probeFile, {
          event: 'request-controls-pinned',
          sessionId,
          turn: payload.turn,
          step: payload.step,
          snapshotTurn: snapshot.turn,
        })
        return forwarded
      }
      const pinned = { ...forwarded }
      if (snapshot.requestControls.maxTokens === undefined) delete pinned.maxTokens
      else pinned.maxTokens = snapshot.requestControls.maxTokens
      if (snapshot.requestControls.temperature === undefined) delete pinned.temperature
      else pinned.temperature = snapshot.requestControls.temperature
      if (snapshot.requestControls.stop === undefined) delete pinned.stop
      else pinned.stop = [...snapshot.requestControls.stop]
      return pinned
    })

    yield ctx.on('session/event', (session, event) => {
      if (session?.id === undefined) return
      const sessionId = String(session.id)
      if (event?.type === 'compaction/end') {
        if (event.data?.error === undefined) clearSession(sessionId, 'segment-rebuild')
        return
      }
      if (event?.type === 'session/end-seed') {
        clearSession(sessionId, 'branch-switch')
        return
      }
      if (event?.type === 'model/selection') {
        clearSession(sessionId, 'model-changed')
      }
    })

    yield ctx.on('session/disposed', (session) => {
      if (session?.id !== undefined) clearSession(String(session.id), 'session-disposed')
    })

    yield () => {
      if (disposed) return
      disposed = true
      pendingPresentations.clear()
      const beforeClear = store.size
      store.clear()
      writeProbe(cfg.probeFile, {
        event: 'dispose',
        snapshotsBeforeClear: beforeClear,
        remainingSnapshots: store.size,
        remainingPending: pendingPresentations.size,
      })
    }
  }, 'dsh-plugin-prefix-freeze reversible effects')
}
