/**
 * dsh-plugin-mcode-prefix-freeze — Step 2 Turn-scoped capability pinning.
 *
 * Provides the lightweight Cordis service `mcodePrefixFreeze` holding
 * Map<sessionId, FrozenTurnSnapshot>. On the first `agent/pre-step` of a Turn
 * (bound to the shared `turnBoundary` projection), the plugin snapshots the
 * assembled System Prompt presentation and the visible tool set, restricts
 * the Agent's inherited tools to that frozen set for the rest of the Turn, and
 * pins the sampling controls seen by `agent/request`. Tool hot-plugs or prompt
 * changes during the Turn are buffered: they become visible only after the
 * next `turn/start` boundary refreshes the snapshot. All listeners and the
 * service registration are owned by one ctx.effect(); its disposer clears the
 * snapshot Map and releases every restriction.
 */

import { appendFileSync } from 'node:fs'
import { clonePresentation, FrozenTurnSnapshotStore } from './src/store.js'

export const name = 'dsh-plugin-mcode-prefix-freeze'
export const inject = ['tools']

const SERVICE_KEY = 'mcodePrefixFreeze'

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

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Lightweight Cordis service exposed as `mcodePrefixFreeze`.
 */
export class McodePrefixFreeze {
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
  const definitions = tools?.getAll?.(agent) ?? []
  const names = []
  const schemas = []
  for (const definition of definitions) {
    if (typeof definition?.name !== 'string') continue
    names.push(definition.name)
    schemas.push({
      name: definition.name,
      description: definition.description ?? '',
      parameters: structuredClone(definition.parameters ?? {}),
    })
  }
  return { names, schemas }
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
      toolCount: snapshot.tools.length,
    })
  }
  return snapshot
}

async function capturePendingPresentation(ctx, session, agent, signal, probeFile) {
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt === undefined) return null
  try {
    const assembly = await systemPrompt.assemble({ agent, session, scope: agent, ...(signal === undefined ? {} : { signal }) })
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
  const service = new McodePrefixFreeze()
  const store = service.store
  const pendingPresentations = new Map()
  let disposed = false

  /** Release any stored restriction for the session and clear pending presentation. */
  const clearSession = (sessionId, reason) => {
    pendingPresentations.delete(sessionId)
    return releaseSnapshot(store, sessionId, cfg.probeFile, reason)
  }

  /** Ensure one snapshot exists for the current Turn at its first pre-step. */
  const freezeTurn = async (payload) => {
    const { agent, signal } = payload
    const session = agent.session
    const sessionId = String(session.id)
    if (ctx.get('tools') === undefined) return
    const turnKey = turnKeyFromBoundary(ctx, session) ?? payload.turn
    const existing = store.get(sessionId)
    if (existing !== undefined && existing.turnKey === turnKey) return

    // A new boundary refreshes: release a stale snapshot/restriction first.
    if (existing !== undefined) clearSession(sessionId, 'refresh')
    else pendingPresentations.delete(sessionId)

    const pending = pendingPresentations.get(sessionId)
    let presentation = pending !== undefined && pending.turnKey === turnKey
      ? pending.presentation
      : null
    if (presentation === null) {
      presentation = await capturePendingPresentation(ctx, session, agent, signal, cfg.probeFile)
    }
    pendingPresentations.delete(sessionId)

    const capturedTools = captureTools(ctx, agent)
    const agentTools = agent.ctx?.tools ?? ctx.get('tools')
    let restrictionDisposer
    let restrictError
    try {
      restrictionDisposer = agentTools.restrict({ allow: [...capturedTools.names] })
    } catch (error) {
      restrictError = errorText(error)
      writeProbe(cfg.probeFile, {
        event: 'restrict-failed',
        sessionId,
        turn: payload.turn,
        reason: restrictError,
      })
    }
    let released = false
    const snapshot = {
      sessionId,
      turn: payload.turn,
      turnKey,
      openTurnStartSeq: typeof turnKey === 'number' ? turnKey : null,
      tools: capturedTools.schemas,
      toolNames: capturedTools.names,
      presentation: presentation ?? { sections: [], contexts: [], variables: {} },
      requestControls: undefined,
      release() {
        if (released) return
        released = true
        try {
          restrictionDisposer?.()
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
      toolCount: snapshot.tools.length,
      toolNames: snapshot.toolNames,
      sectionCount: snapshot.presentation.sections.length,
      contextCount: snapshot.presentation.contexts.length,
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
      const turnKey = turnKeyFromBoundary(ctx, session) ?? null
      const frozen = store.get(sessionId)
      if (frozen !== undefined && frozen.turnKey === turnKey) {
        return clonePresentation(frozen.presentation)
      }
      const pending = pendingPresentations.get(sessionId)
      if (pending !== undefined && pending.turnKey === turnKey) {
        return clonePresentation(pending.presentation)
      }
      const transformed = await next()
      const presentation = clonePresentation(transformed)
      if (turnKey !== null) {
        pendingPresentations.set(sessionId, { turnKey, presentation })
      }
      return transformed
    })

    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (cfg.enabled && payload?.signal?.aborted !== true) {
        try {
          await freezeTurn(payload)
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
      if (event?.type === 'turn/start' && session?.id !== undefined) {
        clearSession(String(session.id), 'turn-start')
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
  }, 'dsh-plugin-mcode-prefix-freeze reversible effects')
}
