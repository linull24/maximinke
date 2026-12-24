/**
 * Pure Session projection for the optional Step 5A async layer.
 *
 * Every model-visible async fact is first committed as an ignorable plugin
 * record (`plugin:async/...`), then this synchronous fold derives the host-only
 * projection state. Replay and fork fold the same log prefix to the same state
 * (only inheritedEventCount reflects the fork cut), and unrelated events return
 * the previous state reference.
 */

export const ASYNC_PROJECTION_KEY = 'async'
export const ASYNC_STATE_VERSION = 2
export const MONITOR_EVENT_RECORD = 'plugin:async/monitor-event'
export const WAKE_RECORD = 'plugin:async/wake'
export const TURN_META_RECORD = 'plugin:async/turn-meta'
export const LEGACY_MONITOR_EVENT_RECORD = 'plugin:mcode/monitor-event'
export const LEGACY_WAKE_RECORD = 'plugin:mcode/wake'
export const LEGACY_TURN_META_RECORD = 'plugin:mcode/turn-meta'
export const MONITOR_EVENT_KINDS = Object.freeze(['line', 'heartbeat', 'deadline', 'cancelled', 'closed'])
export const WAKE_OUTCOMES = Object.freeze([
  'followup', 'inject', 'steer', 'degraded', 'deduped', 'backoff', 'no-agent',
])
export const ASYNC_RECORD_LIMIT = 100
export const ASYNC_MONITOR_EVENT_LIMIT = 200

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isStringOrNull(value) {
  return value === null || typeof value === 'string'
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function requireObject(value, subject) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(subject + ' must be an object')
  }
  return value
}

/** Validate one monitor-event record payload. */
export function normalizeMonitorEventPayload(value) {
  const payload = requireObject(value, 'async monitor-event')
  if (payload.version !== 1) throw new TypeError('async monitor-event.version must be 1')
  if (typeof payload.monitorId !== 'string' || payload.monitorId === '') {
    throw new TypeError('async monitor-event.monitorId must be a non-empty string')
  }
  if (!MONITOR_EVENT_KINDS.includes(payload.eventKind)) {
    throw new TypeError('async monitor-event.eventKind must be one of ' + MONITOR_EVENT_KINDS.join(', '))
  }
  if (typeof payload.text !== 'string') throw new TypeError('async monitor-event.text must be a string')
  if (!isNonNegativeSafeInteger(payload.at)) throw new TypeError('async monitor-event.at must be a non-negative safe integer')
  if (payload.lineIndex !== null && payload.lineIndex !== undefined && !isNonNegativeSafeInteger(payload.lineIndex)) {
    throw new TypeError('async monitor-event.lineIndex must be null or a non-negative safe integer')
  }
  if (payload.channel !== null && payload.channel !== undefined && typeof payload.channel !== 'string') {
    throw new TypeError('async monitor-event.channel must be null or a string')
  }
  if (!isStringOrNull(payload.sourceType ?? null)) throw new TypeError('async monitor-event.sourceType must be null or a string')
  if (!isStringOrNull(payload.ownerSessionId ?? null)) throw new TypeError('async monitor-event.ownerSessionId must be null or a string')
  if (!isStringOrNull(payload.jobId ?? null)) throw new TypeError('async monitor-event.jobId must be null or a string')
  if (!isStringOrNull(payload.spillLocator ?? null)) throw new TypeError('async monitor-event.spillLocator must be null or a string')
  const rawBytes = payload.rawBytes ?? null
  if (rawBytes !== null && !isNonNegativeSafeInteger(rawBytes)) {
    throw new TypeError('async monitor-event.rawBytes must be null or a non-negative safe integer')
  }
  return {
    version: 1,
    monitorId: payload.monitorId,
    jobId: payload.jobId ?? null,
    ownerSessionId: payload.ownerSessionId ?? null,
    sourceType: payload.sourceType ?? null,
    eventKind: payload.eventKind,
    lineIndex: payload.lineIndex ?? null,
    channel: payload.channel ?? null,
    text: payload.text,
    rawBytes,
    spillLocator: payload.spillLocator ?? null,
    at: payload.at,
  }
}

/** Validate one wake-delivery record payload. */
export function normalizeWakePayload(value) {
  const payload = requireObject(value, 'async wake')
  if (payload.version !== 1) throw new TypeError('async wake.version must be 1')
  if (typeof payload.wakeId !== 'string' || payload.wakeId === '') {
    throw new TypeError('async wake.wakeId must be a non-empty string')
  }
  if (typeof payload.reason !== 'string' || payload.reason === '') {
    throw new TypeError('async wake.reason must be a non-empty string')
  }
  if (typeof payload.sourceKind !== 'string' || payload.sourceKind === '') {
    throw new TypeError('async wake.sourceKind must be a non-empty string')
  }
  if (!WAKE_OUTCOMES.includes(payload.outcome)) {
    throw new TypeError('async wake.outcome must be one of ' + WAKE_OUTCOMES.join(', '))
  }
  if (typeof payload.delivery !== 'string' || payload.delivery === '') {
    throw new TypeError('async wake.delivery must be a non-empty string')
  }
  if (payload.messageId !== null && payload.messageId !== undefined && typeof payload.messageId !== 'string') {
    throw new TypeError('async wake.messageId must be null or a string')
  }
  if (payload.dedupeKey !== null && payload.dedupeKey !== undefined && typeof payload.dedupeKey !== 'string') {
    throw new TypeError('async wake.dedupeKey must be null or a string')
  }
  const sourceEventSeq = payload.sourceEventSeq ?? null
  if (sourceEventSeq !== null && !isNonNegativeSafeInteger(sourceEventSeq)) {
    throw new TypeError('async wake.sourceEventSeq must be null or a non-negative safe integer')
  }
  if (typeof payload.silentEligible !== 'boolean') {
    throw new TypeError('async wake.silentEligible must be a boolean')
  }
  if (!isNonNegativeSafeInteger(payload.at)) throw new TypeError('async wake.at must be a non-negative safe integer')
  return {
    version: 1,
    wakeId: payload.wakeId,
    reason: payload.reason,
    sourceKind: payload.sourceKind,
    outcome: payload.outcome,
    delivery: payload.delivery,
    messageId: payload.messageId ?? null,
    dedupeKey: payload.dedupeKey ?? null,
    sourceEventSeq,
    silentEligible: payload.silentEligible,
    at: payload.at,
  }
}

/** Validate one silent-turn metadata record payload. */
export function normalizeTurnMetaPayload(value) {
  const payload = requireObject(value, 'async turn-meta')
  if (payload.version !== 1) throw new TypeError('async turn-meta.version must be 1')
  if (!isNonNegativeSafeInteger(payload.turn)) throw new TypeError('async turn-meta.turn must be a non-negative safe integer')
  if (typeof payload.silent !== 'boolean') throw new TypeError('async turn-meta.silent must be a boolean')
  if (!isStringArray(payload.wakeReasons)) throw new TypeError('async turn-meta.wakeReasons must be a string array')
  if (typeof payload.consumedUserInput !== 'boolean') throw new TypeError('async turn-meta.consumedUserInput must be a boolean')
  if (typeof payload.visibleText !== 'boolean') throw new TypeError('async turn-meta.visibleText must be a boolean')
  if (!isNonNegativeSafeInteger(payload.at)) throw new TypeError('async turn-meta.at must be a non-negative safe integer')
  return {
    version: 1,
    turn: payload.turn,
    silent: payload.silent,
    wakeReasons: [...payload.wakeReasons],
    consumedUserInput: payload.consumedUserInput,
    visibleText: payload.visibleText,
    at: payload.at,
  }
}

function pushCapped(array, item, limit) {
  const next = [...array, item]
  return next.length > limit ? next.slice(next.length - limit) : next
}

function normalizeCounters(value, subject) {
  const source = requireObject(value, subject)
  const out = {}
  for (const [key, count] of Object.entries(source)) {
    if (!isNonNegativeSafeInteger(count)) throw new TypeError(subject + '.' + key + ' must be a non-negative safe integer')
    out[key] = count
  }
  return out
}

function normalizeMonitorSummary(value, subject) {
  const source = requireObject(value, subject)
  const counters = ['eventCount', 'lineCount', 'deadlineCount', 'closedCount', 'cancelledCount']
  const out = {}
  for (const counter of counters) {
    if (!isNonNegativeSafeInteger(source[counter])) {
      throw new TypeError(subject + '.' + counter + ' must be a non-negative safe integer')
    }
    out[counter] = source[counter]
  }
  if (source.lastEventKind !== null && !MONITOR_EVENT_KINDS.includes(source.lastEventKind)) {
    throw new TypeError(subject + '.lastEventKind must be null or a valid monitor event kind')
  }
  if (source.lastSeq !== null && !isNonNegativeSafeInteger(source.lastSeq)) {
    throw new TypeError(subject + '.lastSeq must be null or a non-negative safe integer')
  }
  out.lastEventKind = source.lastEventKind
  out.lastSeq = source.lastSeq
  return out
}

function normalizeMonitorEventEntry(value, index) {
  const source = requireObject(value, 'async monitorEvents[' + String(index) + ']')
  if (!isNonNegativeSafeInteger(source.seq)) throw new TypeError('async monitorEvents seq must be a non-negative safe integer')
  const payload = normalizeMonitorEventPayload({ ...source, version: source.version ?? 1 })
  return { ...payload, seq: source.seq }
}

function normalizeWakeRecordEntry(value, index) {
  const source = requireObject(value, 'async wakeRecords[' + String(index) + ']')
  if (!isNonNegativeSafeInteger(source.seq)) throw new TypeError('async wakeRecords seq must be a non-negative safe integer')
  const payload = normalizeWakePayload({ ...source, version: source.version ?? 1 })
  return { ...payload, seq: source.seq }
}

function normalizeSilentTurnEntry(value, index) {
  const source = requireObject(value, 'async silentTurns[' + String(index) + ']')
  if (!isNonNegativeSafeInteger(source.seq)) throw new TypeError('async silentTurns seq must be a non-negative safe integer')
  const payload = normalizeTurnMetaPayload({ ...source, version: source.version ?? 1 })
  return { ...payload, seq: source.seq }
}

/** Validate a complete projection state and return a detached copy. */
export function normalizeAsyncState(value) {
  const state = requireObject(value, 'async state')
  if (!isNonNegativeSafeInteger(state.wakeCount)) throw new TypeError('async.wakeCount must be a non-negative safe integer')
  const wakeOutcomesSource = requireObject(state.wakeOutcomes, 'async.wakeOutcomes')
  const wakeOutcomes = {}
  for (const outcome of WAKE_OUTCOMES) {
    const count = wakeOutcomesSource[outcome]
    if (!isNonNegativeSafeInteger(count)) {
      throw new TypeError('async.wakeOutcomes.' + outcome + ' must be a non-negative safe integer')
    }
    wakeOutcomes[outcome] = count
  }
  const wakeReasons = {}
  const wakeReasonsSource = requireObject(state.wakeReasons, 'async.wakeReasons')
  for (const [reason, count] of Object.entries(wakeReasonsSource)) {
    if (!isNonNegativeSafeInteger(count)) {
      throw new TypeError('async.wakeReasons.' + reason + ' must be a non-negative safe integer')
    }
    wakeReasons[reason] = count
  }
  if (!Array.isArray(state.wakeRecords)) throw new TypeError('async.wakeRecords must be an array')
  if (!Array.isArray(state.monitorEvents)) throw new TypeError('async.monitorEvents must be an array')
  if (!Array.isArray(state.silentTurns)) throw new TypeError('async.silentTurns must be an array')
  const monitorsSource = requireObject(state.monitors, 'async.monitors')
  const monitors = {}
  for (const [monitorId, summary] of Object.entries(monitorsSource)) {
    monitors[monitorId] = normalizeMonitorSummary(summary, 'async.monitors.' + monitorId)
  }
  if (!isNonNegativeSafeInteger(state.inheritedEventCount)) {
    throw new TypeError('async.inheritedEventCount must be a non-negative safe integer')
  }
  return {
    wakeCount: state.wakeCount,
    wakeOutcomes,
    wakeReasons,
    wakeRecords: state.wakeRecords.map(normalizeWakeRecordEntry),
    monitorEvents: state.monitorEvents.map(normalizeMonitorEventEntry),
    monitors,
    silentTurns: state.silentTurns.map(normalizeSilentTurnEntry),
    inheritedEventCount: state.inheritedEventCount,
  }
}

function emptyWakeOutcomes() {
  const outcomes = {}
  for (const outcome of WAKE_OUTCOMES) outcomes[outcome] = 0
  return outcomes
}

/** Minimal Zod-compatible schema used by the projection registry. */
export const asyncStateSchema = {
  parse(value) {
    return normalizeAsyncState(value)
  },
}

function applyMonitorEvent(state, event) {
  const payload = normalizeMonitorEventPayload(event.data)
  const previous = state.monitors[payload.monitorId] ?? {
    eventCount: 0,
    lineCount: 0,
    deadlineCount: 0,
    closedCount: 0,
    cancelledCount: 0,
    lastEventKind: null,
    lastSeq: null,
  }
  const summary = {
    ...previous,
    eventCount: previous.eventCount + 1,
    lastEventKind: payload.eventKind,
    lastSeq: event.seq,
  }
  if (payload.eventKind === 'line') summary.lineCount += 1
  if (payload.eventKind === 'deadline') summary.deadlineCount += 1
  if (payload.eventKind === 'closed') summary.closedCount += 1
  if (payload.eventKind === 'cancelled') summary.cancelledCount += 1
  const entry = { ...payload, version: 1, seq: event.seq }
  return {
    ...state,
    monitors: { ...state.monitors, [payload.monitorId]: summary },
    monitorEvents: pushCapped(state.monitorEvents, entry, ASYNC_MONITOR_EVENT_LIMIT),
  }
}

function applyWake(state, event) {
  const payload = normalizeWakePayload(event.data)
  const wakeOutcomes = { ...state.wakeOutcomes }
  wakeOutcomes[payload.outcome] += 1
  const wakeReasons = { ...state.wakeReasons }
  wakeReasons[payload.reason] = (wakeReasons[payload.reason] ?? 0) + 1
  const entry = { ...payload, version: 1, seq: event.seq }
  return {
    ...state,
    wakeCount: state.wakeCount + 1,
    wakeOutcomes,
    wakeReasons,
    wakeRecords: pushCapped(state.wakeRecords, entry, ASYNC_RECORD_LIMIT),
  }
}

function applyTurnMeta(state, event) {
  const payload = normalizeTurnMetaPayload(event.data)
  const entry = { ...payload, version: 1, seq: event.seq }
  return {
    ...state,
    silentTurns: pushCapped(state.silentTurns, entry, ASYNC_RECORD_LIMIT),
  }
}

/**
 * Create the host-only projection definition registered as async.
 * @returns {object} ProjectionDefinition
 */
export function createAsyncProjectionDefinition() {
  return {
    key: ASYNC_PROJECTION_KEY,
    stateVersion: ASYNC_STATE_VERSION,
    stateSchema: asyncStateSchema,
    init(_header, inheritedEventCount) {
      return {
        wakeCount: 0,
        wakeOutcomes: emptyWakeOutcomes(),
        wakeReasons: {},
        wakeRecords: [],
        monitorEvents: [],
        monitors: {},
        silentTurns: [],
        inheritedEventCount: Number(inheritedEventCount) || 0,
      }
    },
    apply(state, event) {
      if (event === null || typeof event !== 'object') return state
      switch (event.type) {
        case MONITOR_EVENT_RECORD:
        case LEGACY_MONITOR_EVENT_RECORD:
          return applyMonitorEvent(state, event)
        case WAKE_RECORD:
        case LEGACY_WAKE_RECORD:
          return applyWake(state, event)
        case TURN_META_RECORD:
        case LEGACY_TURN_META_RECORD:
          return applyTurnMeta(state, event)
        default:
          return state
      }
    },
    // Client-visible wire view: the Web Session projection baseline/stream
    // carries async so background monitor/wake state is visible in the
    // stock dsh Web host. summary=false keeps the full state out of session
    // list summaries (rows stay small); baseline/stream readers still get it.
    wire: {
      viewSchema: asyncStateSchema,
      view(state) {
        return state
      },
      summary: false,
    },
  }
}
