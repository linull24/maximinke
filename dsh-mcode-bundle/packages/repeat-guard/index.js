/**
 * dsh-plugin-repeat-guard — system rejection for consecutive polling loops.
 *
 * Registers one prepended tools/pre-execute listener. The first two identical
 * consecutive calls (default maxRepeats=2) pass through next() so every other
 * hook still runs; from the third identical call onward the guard returns a
 * typed deny decision and the tool body is never executed. A different tool
 * call or different arguments resets the consecutive count.
 *
 * State is in memory only, keyed per agent/session, and removed on
 * agent/disposed, session/disposed, and plugin dispose. There are no timers
 * and no polling loops.
 */

import { appendFileSync } from 'node:fs'
import {
  createRepeatCallGuard,
  normalizeConfig,
  REPEAT_CALL_ERROR_CODE,
  REPEAT_CALL_ERROR_NAME,
} from './src/guard.js'

export const name = 'dsh-plugin-repeat-guard'
export const inject = []

export {
  createRepeatCallGuard,
  normalizeConfig,
  REPEAT_CALL_ERROR_CODE,
  REPEAT_CALL_ERROR_NAME,
} from './src/guard.js'

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification diagnostics must never break activation or a tool call.
  }
}

function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id
  return id === undefined || id === null ? null : String(id)
}

/**
 * Mount the duplicate-call guard. All listeners and in-memory state are owned
 * by one ctx.effect() and released on plugin unload.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin config.
 */
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const guard = createRepeatCallGuard({ maxRepeats: cfg.maxRepeats, scope: cfg.scope })
  let disposed = false

  writeProbe(cfg.probeFile, {
    event: 'apply',
    enabled: cfg.enabled,
    maxRepeats: cfg.maxRepeats,
    scope: cfg.scope,
  })

  ctx.effect(function* () {
    if (cfg.enabled && typeof ctx.on === 'function') {
      // Prepend so the guard observes every call reaching this seam, while
      // still delegating allowed calls to next() so existing hooks (question
      // critic, goal-review, auto-review, jobs, plan/permission gates) keep
      // running in their original order and behavior.
      yield ctx.on('tools/pre-execute', (exec, next) => {
        if (disposed) return next()
        const verdict = guard.observe(exec)
        if (!verdict.allowed) {
          writeProbe(cfg.probeFile, {
            event: 'duplicate-rejected',
            sessionId: sessionIdOf(exec),
            toolName: verdict.toolName,
            count: verdict.count,
            maxRepeats: verdict.maxRepeats,
            nested: verdict.nested,
          })
          return {
            kind: 'deny',
            reason: verdict.reason,
            info: { name: REPEAT_CALL_ERROR_NAME, code: REPEAT_CALL_ERROR_CODE },
          }
        }
        return next()
      }, { prepend: true })
      yield ctx.on('agent/disposed', ({ agent }) => {
        if (disposed) return
        const removed = guard.releaseAgent(agent)
        if (removed > 0) {
          writeProbe(cfg.probeFile, { event: 'agent-released', sessionId: String(agent?.session?.id ?? ''), removed })
        }
      })
      yield ctx.on('session/disposed', (session) => {
        if (disposed) return
        const removed = guard.releaseSession(session)
        if (removed > 0) {
          writeProbe(cfg.probeFile, { event: 'session-released', sessionId: String(session?.id ?? ''), removed })
        }
      })
    }
    yield () => {
      if (disposed) return
      disposed = true
      const cleared = guard.clear()
      writeProbe(cfg.probeFile, { event: 'dispose', clearedStates: cleared })
    }
  }, 'dsh-plugin-repeat-guard reversible effect')
}
