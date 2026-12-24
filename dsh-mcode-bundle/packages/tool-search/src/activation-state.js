/**
 * Pure activation-state projection and replay for Step 4 tool search.
 *
 * The projection unit folds both the logical event and the ignorable plugin
 * record carrier `plugin:tool-search/tool-activation` (plus legacy aliases)
 * during live drive and cold replay / fork. Each record carries the complete
 * post-change active tool list, so replay never depends on hidden in-memory
 * deltas.
 *
 * dsh 0.4 keeps `appendPluginRecord` as the experimental plugin-record writer
 * although its documentation says plugins outside the upstream repository must
 * not call it; this package still uses it as the durable ignorable carrier
 * because cold reads reject unknown required events. The projection handle is
 * also the preferred synchronous read source (`handle.stateOf(session)`) now
 * that `snapshotEvents` is deprecated for new production calls.
 */

export const TOOL_ACTIVATION_EVENT = 'tool-search/tool-activation'
export const TOOL_ACTIVATION_RECORD = 'plugin:tool-search/tool-activation'
export const LEGACY_TOOL_ACTIVATION_EVENT = 'mcode/tool-activation'
export const LEGACY_TOOL_ACTIVATION_RECORD = 'plugin:mcode/tool-activation'
export const TOOL_ACTIVATION_PROJECTION_KEY = 'toolActivations'
export const TOOL_ACTIVATION_STATE_VERSION = 1

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function uniqueSortedNames(value) {
  if (!Array.isArray(value)) return undefined
  const names = new Set()
  for (const entry of value) {
    if (typeof entry === 'string' && entry.length > 0) names.add(entry)
  }
  return [...names].sort()
}

/**
 * Normalize one committed event into an activation record.
 * Accepts both the logical event and the ignorable plugin-record carrier.
 */
export function activationStateFromEvent(event) {
  if (!isRecord(event)) return undefined
  if (event.type !== TOOL_ACTIVATION_EVENT && event.type !== TOOL_ACTIVATION_RECORD
    && event.type !== LEGACY_TOOL_ACTIVATION_EVENT && event.type !== LEGACY_TOOL_ACTIVATION_RECORD) return undefined
  const data = event.data
  if (!isRecord(data)) return undefined
  const activeTools = uniqueSortedNames(data.activeTools)
  const added = uniqueSortedNames(data.added)
  if (activeTools === undefined && added === undefined) return undefined
  const search = isRecord(data.search) ? data.search : undefined
  const query = typeof data.query === 'string' ? data.query : typeof search?.query === 'string' ? search.query : null
  const regex = typeof data.regex === 'string' ? data.regex : typeof search?.regex === 'string' ? search.regex : null
  return {
    type: event.type,
    seq: Number.isSafeInteger(event.seq) ? event.seq : null,
    version: Number.isSafeInteger(data.version) ? data.version : TOOL_ACTIVATION_STATE_VERSION,
    callId: typeof data.callId === 'string' ? data.callId : null,
    turnKey: typeof data.turnKey === 'number' || typeof data.turnKey === 'string' ? data.turnKey : null,
    hasActiveTools: activeTools !== undefined,
    activeTools: activeTools ?? [],
    added: added ?? [],
    query,
    regex,
    total: Number.isSafeInteger(search?.total) ? search.total : Number.isSafeInteger(data.total) ? data.total : null,
    returned: Number.isSafeInteger(search?.returned) ? search.returned : Number.isSafeInteger(data.returned) ? data.returned : null,
  }
}

/**
 * Rebuild the active tool set from a session event stream in order.
 * Complete `activeTools` payloads supersede previous state; `added`-only
 * payloads (for in-memory test seeds) union into the current set.
 * @param {readonly object[]} events
 */
export function reconstructToolActivations(events) {
  const active = new Set()
  let recordCount = 0
  let lastCallId = null
  let lastSeq = null
  for (const event of events ?? []) {
    const record = activationStateFromEvent(event)
    if (record === undefined) continue
    recordCount += 1
    if (record.hasActiveTools) {
      active.clear()
      for (const name of record.activeTools) active.add(name)
    }
    for (const name of record.added) active.add(name)
    lastCallId = record.callId
    lastSeq = record.seq
  }
  return {
    activeTools: [...active].sort(),
    recordCount,
    lastCallId,
    lastSeq,
  }
}

/**
 * Build the complete post-change activation payload written by post-execute.
 * @param {{ callId: string, previousActiveTools?: readonly string[], added?: readonly string[], turnKey?: number | string | null, query?: string, regex?: string, total?: number, returned?: number }} input
 */
export function buildToolActivationPayload(input) {
  const previous = new Set(Array.isArray(input.previousActiveTools) ? input.previousActiveTools : [])
  const added = uniqueSortedNames(input.added ?? []) ?? []
  const newAdded = added.filter((name) => !previous.has(name))
  const merged = [...new Set([...previous, ...added])].sort()
  const search = {}
  if (typeof input.query === 'string' && input.query !== '') search.query = input.query
  if (typeof input.regex === 'string' && input.regex !== '') search.regex = input.regex
  if (Number.isSafeInteger(input.total)) search.total = input.total
  if (Number.isSafeInteger(input.returned)) search.returned = input.returned
  return {
    version: TOOL_ACTIVATION_STATE_VERSION,
    callId: String(input.callId ?? ''),
    ...(typeof input.turnKey === 'number' || typeof input.turnKey === 'string' ? { turnKey: input.turnKey } : {}),
    activeTools: merged,
    added: newAdded,
    ...(Object.keys(search).length > 0 ? { search } : {}),
  }
}

/**
 * Read the active tool names from an awaited projection handle when available.
 * dsh 0.4 exposes `ProjectionHandle.stateOf(session)` for synchronous reads;
 * event reconstruction remains a compatibility fallback for lightweight
 * Session doubles and a stopped projection unit.
 * @param {{ stateOf?: (session: object) => { activeTools?: readonly string[] } } | undefined} handle
 * @param {object | undefined} session
 * @returns {string[]}
 */
export function readActiveToolNames(handle, session) {
  if (session === undefined || session === null) return []
  if (handle !== undefined && handle !== null && typeof handle.stateOf === 'function') {
    try {
      const state = handle.stateOf(session)
      if (state !== null && typeof state === 'object' && Array.isArray(state.activeTools)) {
        return uniqueSortedNames(state.activeTools) ?? []
      }
    } catch {
      // A stopped unit or a lightweight Session double falls back to events.
    }
  }
  try {
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    return reconstructToolActivations(events).activeTools
  } catch {
    return []
  }
}

function normalizeProjectionState(value) {
  if (!isRecord(value)) throw new TypeError('toolActivations state must be an object')
  const activeTools = uniqueSortedNames(value.activeTools) ?? []
  const added = uniqueSortedNames(value.added) ?? []
  return {
    activeTools,
    added,
    lastCallId: typeof value.lastCallId === 'string' ? value.lastCallId : null,
    lastSeq: Number.isSafeInteger(value.lastSeq) ? value.lastSeq : null,
    recordCount: Number.isSafeInteger(value.recordCount) && value.recordCount >= 0 ? value.recordCount : 0,
    inheritedEventCount: Number.isSafeInteger(value.inheritedEventCount) && value.inheritedEventCount >= 0
      ? value.inheritedEventCount
      : 0,
  }
}

export const toolActivationStateSchema = {
  parse(value) {
    return normalizeProjectionState(value)
  },
}

/** Create the host-only pure projection registered as `toolActivations`. */
export function createToolActivationProjectionDefinition() {
  return {
    key: TOOL_ACTIVATION_PROJECTION_KEY,
    stateVersion: TOOL_ACTIVATION_STATE_VERSION,
    stateSchema: toolActivationStateSchema,
    init(_header, inheritedEventCount) {
      return {
        activeTools: [],
        added: [],
        lastCallId: null,
        lastSeq: null,
        recordCount: 0,
        inheritedEventCount: Number(inheritedEventCount) || 0,
      }
    },
    apply(state, event) {
      const record = activationStateFromEvent(event)
      if (record === undefined) return state
      const active = new Set(record.hasActiveTools ? record.activeTools : state.activeTools)
      for (const name of record.added) active.add(name)
      return {
        activeTools: [...active].sort(),
        added: [...record.added].sort(),
        lastCallId: record.callId,
        lastSeq: record.seq ?? state.lastSeq,
        recordCount: state.recordCount + 1,
        inheritedEventCount: state.inheritedEventCount,
      }
    },
  }
}
