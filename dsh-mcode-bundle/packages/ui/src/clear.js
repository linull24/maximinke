/**
 * Bunny-session /clear support: session gating, command registration, and
 * result helpers shared by the maximinke UI host and its lightweight tests.
 *
 * Reuses dsh's official commands seam with exact agent-scoped registration
 * through agent.ctx.inject(['commands']), so only Bunny sessions see the
 * command while ordinary sessions keep any native command of the same name.
 */

import { PROJECT_BUNNY_PRESET } from './projects.js'

export const CLEAR_COMMAND_NAME = 'clear'
export const CLEAR_COMMAND_DESCRIPTION = '归档当前会话并新建干净会话'

function readService(ctx, name) {
  try {
    const found = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (found !== undefined && found !== null) return found
  } catch {
    // Missing or inactive service falls back to the declared preset facts.
  }
  try {
    const found = ctx?.[name]
    if (found !== undefined && found !== null) return found
  } catch {
    // Reading an uninjected service can throw in Cordis; fall back.
  }
  return null
}

function safeCall(fn) {
  try { return fn() } catch { return undefined }
}

/**
 * Whether an Agent belongs to a Bunny root session (built-in Project Bunny or
 * bunny preset). Subagent children never qualify.
 */
export function isBunnySessionAgent(ctx, agent) {
  const session = agent?.session
  if (session === undefined || session === null) return false
  const header = session.header ?? {}
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  const presets = readService(ctx, 'agentPresets')
  const live = presets !== null && typeof presets.composedPreset === 'function'
    ? safeCall(() => presets.composedPreset(agent.ctx))
    : undefined
  const recorded = presets !== null && typeof presets.presetForSession === 'function'
    ? safeCall(() => presets.presetForSession(session))
    : undefined
  const preset = typeof live === 'string' && live !== ''
    ? live
    : typeof recorded === 'string' && recorded !== ''
      ? recorded
      : typeof header.agentPreset === 'string' ? header.agentPreset : ''
  return preset === PROJECT_BUNNY_PRESET
}

/** Validate the argument-free /clear grammar. */
export function clearInputProblem(rawInput) {
  if (typeof rawInput === 'string' && rawInput.trim() !== '') return '用法：/clear（无需参数）'
  return ''
}

/**
 * Register /clear as an exact agent-scoped command through the official
 * commands seam. The injected child owns the registration; disposing the
 * returned fiber (or the Agent's own scope) withdraws it.
 */
export function registerAgentClearCommand(agent, definition) {
  const actx = agent?.ctx
  if (actx === undefined || actx === null || typeof actx.inject !== 'function') return null
  try {
    return actx.inject(['commands'], (commandCtx) => {
      const commands = commandCtx?.get?.('commands') ?? commandCtx?.commands
      if (commands === undefined || commands === null || typeof commands.register !== 'function') return
      commands.register(definition)
    })
  } catch (error) {
    return { failed: true, error }
  }
}

/**
 * Maintain agent-scoped /clear registrations for live Bunny sessions only.
 * Withdrawal covers both plugin unload and agent/preset changes; no timers.
 */
export function createBunnyClearRegistrar({ ctx, agents, definition, probe }) {
  const registrations = new Map()
  const disposers = []
  const notify = typeof probe === 'function' ? probe : () => {}

  function sessionIdOf(agent) {
    return String(agent?.id ?? agent?.session?.id ?? '')
  }

  async function disposeOne(sessionId) {
    const entry = registrations.get(sessionId)
    if (entry === undefined) return
    registrations.delete(sessionId)
    if (typeof entry?.dispose === 'function') {
      try { await entry.dispose() } catch { /* already withdrawn */ }
    }
  }

  function refresh(agent) {
    const sessionId = sessionIdOf(agent)
    if (sessionId === '') return
    if (!isBunnySessionAgent(ctx, agent)) {
      void disposeOne(sessionId)
      return
    }
    if (registrations.has(sessionId)) return
    const fiber = registerAgentClearCommand(agent, definition)
    if (fiber === null) return
    if (fiber?.failed === true) {
      notify({ event: 'clear-command-register-error', sessionId, error: String(fiber.error ?? 'inject failed') })
      return
    }
    registrations.set(sessionId, fiber)
    notify({ event: 'clear-command-registered', sessionId, count: registrations.size })
  }

  function lookupAgent(sessionId) {
    try {
      if (typeof agents.get === 'function') {
        const found = agents.get(sessionId)
        if (found !== undefined && found !== null) return found.agent ?? found
      }
      if (typeof agents.list === 'function') {
        return (agents.list() ?? []).find((agent) => sessionIdOf(agent) === String(sessionId))
      }
    } catch {
      return undefined
    }
    return undefined
  }

  if (typeof agents.list === 'function') {
    for (const agent of agents.list() ?? []) refresh(agent)
  }
  if (typeof ctx?.on === 'function') {
    const offCreated = ctx.on('agent/created', (payload) => {
      if (payload?.agent !== undefined && payload?.agent !== null) refresh(payload.agent)
    })
    if (typeof offCreated === 'function') disposers.push(offCreated)
    const offDisposed = ctx.on('agent/disposed', (payload) => {
      const sessionId = sessionIdOf(payload?.agent)
      if (sessionId !== '') void disposeOne(sessionId)
    })
    if (typeof offDisposed === 'function') disposers.push(offDisposed)
    const offPreset = ctx.on('agent-preset/selected', (sessionId) => {
      const agent = lookupAgent(sessionId)
      if (agent !== undefined) refresh(agent)
    })
    if (typeof offPreset === 'function') disposers.push(offPreset)
  }

  return {
    count: () => registrations.size,
    sessionIds: () => [...registrations.keys()],
    refresh,
    dispose: async () => {
      for (let index = disposers.length - 1; index >= 0; index -= 1) {
        try { disposers[index]() } catch { /* ignore */ }
      }
      disposers.length = 0
      for (const sessionId of [...registrations.keys()]) {
        await disposeOne(sessionId)
      }
      registrations.clear()
    },
  }
}

/** Parse the JSON payload returned by the Host /clear command. */
export function clearResultPayload(result) {
  if (result === undefined || result === null || result.kind !== 'success') return null
  if (typeof result.text !== 'string') return null
  try {
    const payload = JSON.parse(result.text)
    if (payload === null || typeof payload !== 'object') return null
    if (typeof payload.sessionId !== 'string' || payload.sessionId === '') return null
    return {
      archivedSessionId: typeof payload.archivedSessionId === 'string' ? payload.archivedSessionId : '',
      sessionId: payload.sessionId,
      workspaceId: typeof payload.workspaceId === 'string' ? payload.workspaceId : '',
    }
  } catch {
    return null
  }
}

/** Build the Host command definition for /clear. */
export function createClearCommandDefinition({ isBunny, clearSession }) {
  return {
    name: CLEAR_COMMAND_NAME,
    description: CLEAR_COMMAND_DESCRIPTION,
    handler: async (invocation) => {
      const agent = invocation?.agent
      if (agent === undefined || agent === null) return { kind: 'error', text: '没有可清理的会话' }
      if (!isBunny(agent)) return { kind: 'error', text: '/clear 仅适用于 Bunny 会话' }
      const problem = clearInputProblem(invocation?.rawInput ?? '')
      if (problem !== '') return { kind: 'error', text: problem }
      const sessionId = String(agent?.id ?? agent?.session?.id ?? '')
      if (sessionId === '') return { kind: 'error', text: '没有可清理的会话' }
      try {
        const outcome = await clearSession(agent, sessionId)
        return {
          kind: 'success',
          text: JSON.stringify({
            cleared: true,
            archivedSessionId: outcome.archivedSessionId,
            sessionId: outcome.sessionId,
            workspaceId: outcome.workspaceId ?? '',
          }),
        }
      } catch (error) {
        return { kind: 'error', text: '清理会话失败：' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  }
}
