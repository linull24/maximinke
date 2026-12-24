/**
 * Pure Session projection for upstream compaction state.
 *
 * Extended logical event: compactor/compaction-committed. Legacy aliases remain accepted.
 * Durable carrier: plugin:compactor/compaction-committed (ignorable plugin record).
 */

export const COMPACTION_KEY = 'compaction'
export const COMPACTION_EVENT = 'compactor/compaction-committed'
export const COMPACTION_RECORD = 'plugin:compactor/compaction-committed'
export const LEGACY_COMPACTION_EVENT = 'mcode/compaction-committed'
export const LEGACY_COMPACTION_RECORD = 'plugin:mcode/compaction-committed'
export const COMPACTION_STATE_VERSION = 1

function isNonNegativeSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validateRange(value) {
  if (value === null) return null
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('compaction.shadowedRange must be null or { start, end }')
  }
  if (!isNonNegativeSafeInteger(value.start) || !isNonNegativeSafeInteger(value.end)) {
    throw new TypeError('compaction.shadowedRange must hold non-negative integer seqs')
  }
  return { start: value.start, end: value.end }
}

/**
 * Validate and normalize a complete compaction state (also the event payload
 * shape). Returning a new object keeps the projection state plain JSON.
 * @param {unknown} value - candidate state.
 * @returns {object} cloned complete compaction state.
 */
export function normalizeCompactionState(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('compaction state must be an object')
  }
  const state = value
  if (state.summary !== null && typeof state.summary !== 'string') {
    throw new TypeError('compaction.summary must be null or a string')
  }
  if (!isNonNegativeSafeInteger(state.cutSeq)) {
    throw new TypeError('compaction.cutSeq must be a non-negative safe integer')
  }
  if (!isNonNegativeSafeInteger(state.inheritedEventCount)) {
    throw new TypeError('compaction.inheritedEventCount must be a non-negative safe integer')
  }
  if (state.compactionId !== null && typeof state.compactionId !== 'string') {
    throw new TypeError('compaction.compactionId must be null or a string')
  }
  if (state.summarySeq !== null && !isNonNegativeSafeInteger(state.summarySeq)) {
    throw new TypeError('compaction.summarySeq must be null or a non-negative safe integer')
  }
  const shadowedRange = validateRange(state.shadowedRange)
  if (!Array.isArray(state.shadowedSeqs) || !state.shadowedSeqs.every(isNonNegativeSafeInteger)) {
    throw new TypeError('compaction.shadowedSeqs must be an array of non-negative safe integers')
  }
  if (state.tokensBefore !== null && !isNonNegativeSafeInteger(state.tokensBefore)) {
    throw new TypeError('compaction.tokensBefore must be null or a non-negative safe integer')
  }
  if (state.tokensAfter !== null && !isNonNegativeSafeInteger(state.tokensAfter)) {
    throw new TypeError('compaction.tokensAfter must be null or a non-negative safe integer')
  }
  if (state.provider !== null && typeof state.provider !== 'string') {
    throw new TypeError('compaction.provider must be null or a string')
  }
  if (state.model !== null && typeof state.model !== 'string') {
    throw new TypeError('compaction.model must be null or a string')
  }
  return {
    summary: state.summary,
    cutSeq: state.cutSeq,
    inheritedEventCount: state.inheritedEventCount,
    compactionId: state.compactionId,
    summarySeq: state.summarySeq,
    shadowedRange,
    shadowedSeqs: [...state.shadowedSeqs],
    tokensBefore: state.tokensBefore,
    tokensAfter: state.tokensAfter,
    provider: state.provider,
    model: state.model,
  }
}

/** Minimal Zod-compatible state schema used by the projection registry. */
export const compactionStateSchema = {
  parse(value) {
    return normalizeCompactionState(value)
  },
}

/**
 * Create the host-only ProjectionDefinition registered as `compaction`.
 * @returns {object} ProjectionDefinition
 */
export function createCompactionProjectionDefinition() {
  return {
    key: COMPACTION_KEY,
    stateVersion: COMPACTION_STATE_VERSION,
    stateSchema: compactionStateSchema,
    init(_header, inheritedEventCount) {
      return {
        summary: null,
        cutSeq: 0,
        inheritedEventCount: Number(inheritedEventCount) || 0,
        compactionId: null,
        summarySeq: null,
        shadowedRange: null,
        shadowedSeqs: [],
        tokensBefore: null,
        tokensAfter: null,
        provider: null,
        model: null,
      }
    },
    apply(state, event) {
      if (event.type !== COMPACTION_EVENT && event.type !== COMPACTION_RECORD
        && event.type !== LEGACY_COMPACTION_EVENT && event.type !== LEGACY_COMPACTION_RECORD) {
        return state
      }
      const payload = normalizeCompactionState(event.data)
      return {
        ...payload,
        inheritedEventCount: state.inheritedEventCount,
      }
    },
  }
}
