/**
 * dsh-plugin-tool-search — Step 4 deferred tool search upstream of PTC.
 *
 * The dsh-facing wrapper wires the public `ctx.tools.register()` and
 * `appendPluginRecord()` seams into the pure runtime in src/plugin.js.
 * See that module and src/tool-view.js for the three-role toolView Seam.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import {
  createToolSearchApply,
  inject as pluginInject,
  SEARCH_TOOLS_NAME,
  name as pluginName,
} from './src/plugin.js'

export const name = pluginName
export const inject = pluginInject
export { SEARCH_TOOLS_NAME }
export {
  TOOL_ACTIVATION_EVENT,
  TOOL_ACTIVATION_PROJECTION_KEY,
  TOOL_ACTIVATION_RECORD,
  createToolActivationProjectionDefinition,
} from './src/activation-state.js'
export {
  TOOL_VIEW_PROVIDER_PRIORITY,
  TOOL_VIEW_SERVICE,
  ToolView,
} from './src/tool-view.js'

const internalApply = createToolSearchApply({ defineTool, appendPluginRecord })

export async function apply(ctx, config = {}) {
  return await internalApply(ctx, config)
}
