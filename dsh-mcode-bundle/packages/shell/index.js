/**
 * dsh-plugin-mcode-shell — Step 0 reversible shell plugin.
 *
 * The shell registers one ctx.effect() and nothing else: apply(ctx) has no
 * shared-context side effect. When a probeFile is configured (for isolated
 * verification only), it appends one JSON line on apply and one on dispose so
 * a real headless run can prove both lifecycle edges without touching dsh.
 */

import { appendFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'

export const name = 'dsh-plugin-mcode-shell'
export const inject = []

export const Config = z.object({
  /** Optional verification-only JSONL probe path; empty means no file I/O. */
  probeFile: z.string().default(''),
})

function recordProbe(file, event) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, event, pid: process.pid, time: Date.now() }) + '\n')
  } catch {
    // Verification diagnostics must never break plugin activation or unloading.
  }
}

/**
 * Mount the reversible shell. The effect's disposer is invoked by Cordis in
 * LIFO order on plugin unload and process shutdown.
 * @param {object} ctx - Cordis plugin context.
 * @param {{ probeFile?: string }} [config] - shell config.
 */
export function apply(ctx, config = {}) {
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  let disposed = false
  ctx.effect(function* () {
    recordProbe(probeFile, 'apply')
    yield () => {
      if (disposed) return
      disposed = true
      recordProbe(probeFile, 'dispose')
    }
  }, 'dsh-plugin-mcode-shell reversible effect')
}
