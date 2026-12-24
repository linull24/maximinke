/**
 * Pure session-store state reconstruction for run_code's `store` / `load`.
 *
 * dsh 0.3 refuses unknown required session events during cold reads, so
 * production writes use the ignorable plugin-record carrier
 * `plugin:ptc-quickjs/ptc-store` through `appendPluginRecord()`. The logical event
 * name from the design is `ptc-quickjs/ptc-store`; reconstruction also accepts the legacy `mcode/ptc-store` name so
 * in-memory seeds and tests can use either name.
 *
 * A record carries the complete post-change store map in `entries` (key to
 * value JSON text), matching the checkpoint pattern of Step 1: replaying the
 * log in order yields the same map without depending on hidden deltas.
 * @module dsh-plugin-ptc-quickjs/src/store-state
 */

export const PTC_STORE_EVENT = 'ptc-quickjs/ptc-store'
export const PTC_STORE_RECORD = 'plugin:ptc-quickjs/ptc-store'
export const LEGACY_PTC_STORE_EVENT = 'mcode/ptc-store'
export const LEGACY_PTC_STORE_RECORD = 'plugin:mcode/ptc-store'
export const PTC_STORE_STATE_VERSION = 1
export const DEFAULT_MAX_STORE_KEY_LENGTH = 128

/** Whether a value is a plain JSON object record. */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a stored value text is valid lossless JSON. */
function isValidValueJson(value) {
  if (typeof value !== 'string') return false
  try {
    JSON.parse(value)
    return true
  } catch {
    return false
  }
}

/** Normalize one committed session event into a store-state record. */
export function storeStateFromEvent(event) {
  if (event === null || typeof event !== 'object') return undefined
  const type = event.type
  if (type !== PTC_STORE_EVENT && type !== PTC_STORE_RECORD && type !== LEGACY_PTC_STORE_EVENT && type !== LEGACY_PTC_STORE_RECORD) return undefined
  const data = event.data
  if (!isRecord(data)) return undefined
  const entries = isRecord(data.entries) ? data.entries : undefined
  const writes = Array.isArray(data.writes) ? data.writes : undefined
  if (entries === undefined && writes === undefined) return undefined
  return {
    type,
    seq: event.seq,
    callId: typeof data.callId === 'string' ? data.callId : null,
    entries: entries === undefined
      ? undefined
      : Object.fromEntries(Object.entries(entries).filter(([, value]) => typeof value === 'string' && isValidValueJson(value))),
    writes: writes === undefined
      ? undefined
      : writes.filter((write) => isRecord(write) && typeof write.key === 'string' && isValidValueJson(write.valueJson)),
  }
}

/**
 * Rebuild the persistent store map from a session event stream in order.
 * @param {readonly object[]} events - session snapshot events (or in-memory seeds).
 * @returns {Map<string, string>} key to JSON value text.
 */
export function reconstructStoreState(events) {
  const state = new Map()
  for (const event of events ?? []) {
    const record = storeStateFromEvent(event)
    if (record === undefined) continue
    if (record.entries !== undefined) {
      // Complete post-change state: it supersedes the previous map.
      state.clear()
      for (const [key, valueJson] of Object.entries(record.entries)) state.set(key, valueJson)
      continue
    }
    for (const write of record.writes ?? []) state.set(write.key, write.valueJson)
  }
  return state
}

/**
 * Build the complete post-change payload persisted by tools/post-execute.
 * @param {{ callId: string, entries: Map<string, string>, writes: readonly { key: string, desc?: string }[] }} input
 * @returns {{ version: number, callId: string, entries: Record<string, string>, writes: { key: string, desc?: string }[] }}
 */
export function buildStoreRecordPayload(input) {
  const seen = new Set()
  return {
    version: PTC_STORE_STATE_VERSION,
    callId: String(input.callId),
    entries: Object.fromEntries([...input.entries.entries()]),
    // Keep the per-call write log too: it documents which keys changed and
    // carries optional human descriptions without affecting reconstruction.
    writes: input.writes.map((write) => ({
      key: write.key,
      ...(typeof write.desc === 'string' ? { desc: write.desc } : {}),
    })).filter((write) => {
      if (seen.has(write.key)) return false
      seen.add(write.key)
      return true
    }),
  }
}

/**
 * Validate one `store` call's key and JSON text against the configured limits.
 * @param {{ key: unknown, valueJson: unknown, desc?: unknown, maxKeyLength?: number, maxBytes?: number }} input
 * @returns {string | undefined} refusal message, or undefined when accepted.
 */
export function validateStoreWrite(input) {
  const maxKeyLength = Number.isSafeInteger(input.maxKeyLength) && input.maxKeyLength > 0
    ? input.maxKeyLength
    : DEFAULT_MAX_STORE_KEY_LENGTH
  if (typeof input.key !== 'string' || input.key.length === 0 || input.key.length > maxKeyLength) {
    return `store key must be a non-empty string of at most ${maxKeyLength} characters`
  }
  if (typeof input.valueJson !== 'string' || !isValidValueJson(input.valueJson)) {
    return 'store value must be lossless JSON text'
  }
  if (input.desc !== undefined && typeof input.desc !== 'string') {
    return 'store description must be a string'
  }
  if (Number.isSafeInteger(input.maxBytes) && input.maxBytes > 0 && input.valueJson.length > input.maxBytes) {
    return `store value exceeds the ${input.maxBytes}-character per-value limit`
  }
  return undefined
}

/** Validate one `load` call's key against the configured limit. */
export function validateStoreKey(key, maxKeyLength = DEFAULT_MAX_STORE_KEY_LENGTH) {
  if (typeof key !== 'string' || key.length === 0 || key.length > maxKeyLength) {
    return `store key must be a non-empty string of at most ${maxKeyLength} characters`
  }
  return undefined
}
