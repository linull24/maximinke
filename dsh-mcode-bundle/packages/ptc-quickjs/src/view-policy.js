/**
 * Pure PTC view-refresh, control-tool, and native-tool preservation policy.
 *
 * Visible control tools (direct user interaction, skill loading, tool search,
 * goals, feature requests) stay top-level alongside run_code. Tools without
 * native `deferLoading` metadata remain inline in the folded `run_code` view on
 * initial load, after a view rebuild, and after session restore, even when an
 * optional upstream tool-view provider hides deferred tools. Tool-activation
 * records refresh the view inside the same dsh Turn so hits are callable on
 * the next model step rather than after a new user Turn.
 */

export const TOOL_ACTIVATION_EVENT = 'tool-search/tool-activation'
export const TOOL_ACTIVATION_RECORD = 'plugin:tool-search/tool-activation'
export const LEGACY_TOOL_ACTIVATION_EVENT = 'mcode/tool-activation'
export const LEGACY_TOOL_ACTIVATION_RECORD = 'plugin:mcode/tool-activation'
export const DEFERRED_ACTIVATED_SYMBOL = Symbol.for('dsh.deferredActivated')

/**
 * Tools exposed as top-level direct tools alongside run_code.
 */
export const CONTROL_TOOL_NAMES = new Set([
  'ask_user_question',
  'skill',
  'search_tools',
  'bunny_ask_user',
  'bunny_consent',
  'bunny_send_to_user',
  'create_goal',
  'get_goal',
  'update_goal',
  'request_feature_enable',
])

/** True when a tool is a visible top-level control tool under PTC. */
export function isControlToolName(name) {
  return typeof name === 'string' && CONTROL_TOOL_NAMES.has(name)
}

/** True on a seam definition marked runtime-only activated deferred by tool-search. */
export function isActivatedDeferredDefinition(definition) {
  return definition !== null && typeof definition === 'object'
    && definition[DEFERRED_ACTIVATED_SYMBOL] === true
}

/** True when a tool definition does not opt into deferred loading. */
export function isDeferredToolDefinition(definition) {
  if (definition === null || typeof definition !== 'object') return false
  if (definition.deferLoading === true) return true
  if (definition.loading === 'on_demand' || definition.deferred === true || definition.onDemand === true) return true
  return definition.source === 'configured' && definition.loading !== undefined && definition.loading !== 'default'
}

/** True when a tool name is a valid native/capability name. */
export function isNativeToolName(name) {
  return typeof name === 'string' && name.length > 0
}

/**
 * Return the probe reason when a session event invalidates a cached PTC view.
 * @param {{ type?: string }} event
 * @returns {string | undefined}
 */
export function viewInvalidationReason(event) {
  if (event === null || typeof event !== 'object') return undefined
  if (event.type === 'turn/start') return 'turn-start'
  if (event.type === TOOL_ACTIVATION_EVENT || event.type === TOOL_ACTIVATION_RECORD
    || event.type === LEGACY_TOOL_ACTIVATION_EVENT || event.type === LEGACY_TOOL_ACTIVATION_RECORD) {
    return 'tool-activation'
  }
  return undefined
}

/**
 * Merge native definitions back into a seam-transformed tool list.
 *
 * Order follows the raw catalog for retained definitions; seam-only entries
 * (such as activated plugin tools) keep their order and are appended when they
 * do not appear in the raw catalog.
 * @param {readonly object[]} rawDefinitions
 * @param {readonly object[]} seamDefinitions
 * @returns {object[]}
 */
export function preserveNativeDefinitions(rawDefinitions, seamDefinitions) {
  if (!Array.isArray(rawDefinitions)) return Array.isArray(seamDefinitions) ? [...seamDefinitions] : []
  if (!Array.isArray(seamDefinitions)) return [...rawDefinitions]
  const seamByName = new Map(
    seamDefinitions
      .filter((definition) => definition !== null && typeof definition === 'object' && typeof definition.name === 'string')
      .map((definition) => [definition.name, definition]),
  )
  const merged = []
  const seen = new Set()
  for (const definition of rawDefinitions) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue
    if (seen.has(definition.name)) continue
    const seamDefinition = seamByName.get(definition.name)
    if (seamDefinition !== undefined) {
      merged.push(seamDefinition)
      seen.add(definition.name)
      continue
    }
    if (!isDeferredToolDefinition(definition)) {
      merged.push(definition)
      seen.add(definition.name)
    }
  }
  for (const definition of seamDefinitions) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue
    if (seen.has(definition.name)) continue
    merged.push(definition)
    seen.add(definition.name)
  }
  return merged
}

/**
 * Partition a PTC view into top-level control tools and run_code child tools.
 *
 * Raw definitions win for control entries so optional providers cannot hide
 * user-interaction or search gateways; non-deferred tools are restored into
 * the child list; definitions opting into deferLoading stay deferred until
 * activated.
 * @param {readonly object[]} rawDefinitions
 * @param {readonly object[]} seamDefinitions
 * @returns {{ mergedDefinitions: object[], controlDefinitions: object[], childDefinitions: object[], restoredNativeTools: string[] }}
 */
export function partitionToolView(rawDefinitions, seamDefinitions) {
  const mergedDefinitions = preserveNativeDefinitions(rawDefinitions, seamDefinitions)
  const seamNames = new Set(
    (Array.isArray(seamDefinitions) ? seamDefinitions : [])
      .filter((definition) => definition !== null && typeof definition === 'object' && typeof definition.name === 'string')
      .map((definition) => definition.name),
  )
  const restoredNativeTools = [...new Set(
    mergedDefinitions
      .filter((definition) => !seamNames.has(definition.name))
      .map((definition) => definition.name),
  )].sort()
  const controlDefinitions = []
  const controlSeen = new Set()
  for (const definition of [...(Array.isArray(rawDefinitions) ? rawDefinitions : []), ...mergedDefinitions]) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue
    if (!isControlToolName(definition.name) || controlSeen.has(definition.name)) continue
    controlDefinitions.push(definition)
    controlSeen.add(definition.name)
  }
  const childDefinitions = mergedDefinitions.filter((definition) => !isControlToolName(definition.name))
  return { mergedDefinitions, controlDefinitions, childDefinitions, restoredNativeTools }
}
