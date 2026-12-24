/**
 * dsh-plugin-async — optional Step 5A asynchronous foundation layer.
 *
 * Registers asyncRuntime and its waitRuntime / monitorRuntime / wakeRuntime
 * sub-services plus the wait, monitor, and monitor_cancel
 * tools, all owned by one reversible ctx.effect() and lifetime. It does not
 * touch the core tool view, prefix freeze, compaction, or dsh core source, and
 * it is not mounted by the default bundle patch.
 */

import { HarnessError, createUserMessage } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { configureAsyncErrorBase } from './src/errors.js'
import { createAsyncPlugin } from './src/plugin.js'

configureAsyncErrorBase(HarnessError)

const plugin = createAsyncPlugin({ defineTool, createUserMessage, appendPluginRecord })

export const name = plugin.name
export const inject = plugin.inject
export function apply(ctx, config = {}) {
  return plugin.apply(ctx, config)
}

export { normalizeConfig, AsyncService } from './src/plugin.js'
export { WaitGraph } from './src/wait-graph.js'
export { WaitService, WAIT_KINDS } from './src/wait-service.js'
export { WakeService, SYSTEM_WAKE_REASONS, SILENCEABLE_WAKE_REASONS, evaluateTurnSilence } from './src/wake.js'
export { Monitors, MONITOR_KIND } from './src/monitors.js'
export {
  createAsyncProjectionDefinition,
  ASYNC_PROJECTION_KEY,
  ASYNC_STATE_VERSION,
  MONITOR_EVENT_RECORD,
  WAKE_RECORD,
  TURN_META_RECORD,
} from './src/projection.js'
export { ASYNC_ERROR_CODES, createAsyncError } from './src/errors.js'
