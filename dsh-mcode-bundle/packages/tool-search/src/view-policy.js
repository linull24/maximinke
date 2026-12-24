/**
 * Selection policy for deferred tool search.
 *
 * Native/builtin tools and visible top-level control tools are never Tool
 * Search candidates; they stay visible in the model-facing PTC view. Candidates
 * opt in through the native dsh `deferLoading: true` definition metadata (or
 * compatible explicit deferred/on-demand flags), excluding the `search_tools`
 * gateway. Activated deferred hits rejoin the view for the next model step
 * marked as runtime-only so PTC can make them callable inside `run_code`
 * without changing its fixed declaration.
 */

export const SEARCH_TOOLS_GATEWAY = 'search_tools'
export const RESERVED_RUN_CODE_NAME = 'run_code'
/** Non-enumerable marker on activated deferred definitions (shared with PTC). */
export const DEFERRED_ACTIVATED_SYMBOL = Symbol.for('dsh.deferredActivated')

/** Direct/top-level control tools are visible controls, never deferred candidates. */
export const NON_CANDIDATE_CONTROL_NAMES = new Set([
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

/**
 * True when a tool definition opts into native deferred loading.
 * @param {object | null | undefined} definition
 */
export function isDeferredToolDefinition(definition) {
  if (definition === null || typeof definition !== 'object') return false
  if (definition.deferLoading === true) return true
  if (definition.loading === 'on_demand' || definition.deferred === true || definition.onDemand === true) return true
  return definition.source === 'configured' && definition.loading !== undefined && definition.loading !== 'default'
}

/** True when a tool definition is a Tool Search candidate per upstream disclosure rules. */
export function isDeferredCandidate(definition) {
  if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') return false
  const name = definition.name
  if (name === SEARCH_TOOLS_GATEWAY || name === RESERVED_RUN_CODE_NAME) return false
  if (NON_CANDIDATE_CONTROL_NAMES.has(name)) return false
  if (definition.loading === 'default') return false
  return isDeferredToolDefinition(definition)
}

/** True on a definition copy that tool-search activated for runtime-only callability. */
export function isActivatedDeferredDefinition(definition) {
  return definition !== null && typeof definition === 'object'
    && definition[DEFERRED_ACTIVATED_SYMBOL] === true
}

/** Clone a definition and mark it runtime-only activated (does not mutate input). */
export function markActivatedDeferred(definition) {
  const clone = { ...definition }
  Object.defineProperty(clone, DEFERRED_ACTIVATED_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: false,
  })
  return clone
}

/** Filter definitions down to the deferred candidate catalog. */
export function selectDeferCandidates(definitions) {
  return (definitions ?? []).filter(isDeferredCandidate)
}

/**
 * Select visible tools for one PTC view transform.
 * @param {readonly object[]} definitions - full visible catalog.
 * @param {Iterable<string>} activeNames - tools activated by earlier searches.
 * @returns {object[]} native/control tools plus active deferred tools, excluding the gateway.
 */
export function selectDeferredToolView(definitions, activeNames) {
  const active = activeNames instanceof Set ? activeNames : new Set(activeNames ?? [])
  const selected = []
  for (const definition of definitions ?? []) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue
    if (definition.name === SEARCH_TOOLS_GATEWAY) continue
    if (!isDeferredCandidate(definition) || active.has(definition.name)) selected.push(definition)
  }
  return selected
}
