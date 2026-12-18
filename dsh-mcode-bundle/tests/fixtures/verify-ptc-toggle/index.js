/**
 * Test-only in-process unload fixture for Step 3.
 *
 * Mounts dsh-plugin-mcode-ptc-quickjs as a child Cordis plugin and disposes it
 * in tools/post-execute immediately after the first run_code tool result has
 * settled. The next model step then sees the untouched native JSON Schema tool
 * entries, and the ptc probe records the sandbox pool disposal stats.
 */

import { appendFileSync } from 'node:fs'
import * as ptcPlugin from '../../../packages/ptc-quickjs/index.js'

export const name = '@mcode-fixture/verify-ptc-toggle'
export const inject = ['tools', 'mcodePrefixFreeze']

function appendLog(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ time: Date.now(), ...record }) + '\n')
  } catch {
    // Diagnostics are best-effort.
  }
}

/**
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - fixture config.
 */
export function apply(ctx, config = {}) {
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  const ptcProbeFile = typeof config?.ptcProbeFile === 'string' ? config.ptcProbeFile : ''
  let fiber
  let unloaded = false
  ctx.effect(function* () {
    fiber = ctx.plugin(ptcPlugin, {
      enabled: true,
      probeFile: ptcProbeFile,
      timeoutMs: Number.isSafeInteger(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 3000,
      memoryLimitBytes: Number.isSafeInteger(config?.memoryLimitBytes) && config.memoryLimitBytes > 0
        ? config.memoryLimitBytes
        : 16 * 1024 * 1024,
    })
    appendLog(probeFile, { kind: 'ptc-mounted', fiberUid: fiber?.uid ?? null })
    yield ctx.on('tools/post-execute', async (exec, _result, next) => {
      const decision = await next()
      if (!unloaded && exec?.name === 'run_code' && fiber !== undefined) {
        unloaded = true
        const sessionId = exec?.agent?.session?.id === undefined ? null : String(exec.agent.session.id)
        const callId = String(exec?.callId ?? '')
        await fiber.dispose()
        appendLog(probeFile, {
          kind: 'ptc-unloaded-after-run',
          sessionId,
          callId,
          fiberUid: fiber?.uid ?? null,
        })
      }
      return decision
    })
    yield () => {
      if (fiber !== undefined && fiber.uid !== null) void fiber.dispose()
    }
  }, '@mcode-fixture/verify-ptc-toggle effects')
}
