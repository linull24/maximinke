/**
 * Token budget arithmetic adapted from MCode's context-manager budget model.
 *
 * C = model context window, O = output reservation (configured request output
 * capped at a quarter of the window, or the quarter when unknown),
 * R = reserveTokens, S = safetyMargin.
 *
 * Trigger line: C - O - R - S.
 * Provider hard input limit: min(floor(0.95 * C), C - R, C - O - S).
 *
 * Derived from the MIT-licensed MiniMax Code context-manager budget; see
 * repository NOTICE.md.
 */

export const DEFAULT_RESERVE_TOKENS = 16_384
export const DEFAULT_SAFETY_MARGIN = 2_048
export const DEFAULT_CONTEXT_WINDOW_FALLBACK = 128_000
export const PROVIDER_INPUT_RATIO = 0.95

function assertNonNegativeSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(field + ' must be a non-negative safe integer, got ' + String(value))
  }
}

function assertPositiveSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(field + ' must be a positive safe integer, got ' + String(value))
  }
}

/**
 * Resolve the C - O - R - S compaction budget for one routed model.
 * @param {{ contextWindow: number, maxOutputTokens?: number, reserveTokens: number, safetyMargin: number }} input
 * @returns {{ contextWindow: number, configuredOutputTokens: number, outputReserve: number, reserveTokens: number, safetyMargin: number, triggerAt: number, providerInputLimit: number }}
 */
export function resolveTokenBudget(input) {
  assertPositiveSafeInteger(input.contextWindow, 'contextWindow')
  assertNonNegativeSafeInteger(input.reserveTokens, 'reserveTokens')
  assertNonNegativeSafeInteger(input.safetyMargin, 'safetyMargin')
  if (input.maxOutputTokens !== undefined) {
    assertNonNegativeSafeInteger(input.maxOutputTokens, 'maxOutputTokens')
  }
  const quarter = Math.floor(input.contextWindow / 4)
  const configuredOutputTokens = input.maxOutputTokens !== undefined && input.maxOutputTokens > 0
    ? input.maxOutputTokens
    : quarter
  const outputReserve = Math.min(configuredOutputTokens, quarter)
  const providerInputLimit = Math.max(
    1,
    Math.min(
      Math.floor(input.contextWindow * PROVIDER_INPUT_RATIO),
      input.contextWindow - input.reserveTokens,
      input.contextWindow - outputReserve - input.safetyMargin,
    ),
  )
  const triggerAt = Math.max(
    1,
    Math.min(
      providerInputLimit,
      input.contextWindow - outputReserve - input.reserveTokens - input.safetyMargin,
    ),
  )
  return {
    contextWindow: input.contextWindow,
    configuredOutputTokens,
    outputReserve,
    reserveTokens: input.reserveTokens,
    safetyMargin: input.safetyMargin,
    triggerAt,
    providerInputLimit,
  }
}

/**
 * Whether current measured tokens have crossed the compaction trigger.
 * @param {number} usedTokens - current projected token pressure.
 * @param {{ triggerAt: number }} budget - resolved budget.
 * @returns {boolean}
 */
export function shouldCompact(usedTokens, budget) {
  return Number.isFinite(usedTokens) && usedTokens > budget.triggerAt
}

/**
 * Checkpoint output budget adapted from MCode's checkpoint-prompt helper:
 * reserves 4/5 of reserveTokens as floor, window/8 as share, capped by the
 * model's output limit.
 * @param {number} reserveTokens - configured reserve.
 * @param {number} modelMaxOutputTokens - model output cap.
 * @param {number} contextWindow - model context window.
 * @returns {number}
 */
export function checkpointMaxOutputTokens(reserveTokens, modelMaxOutputTokens, contextWindow) {
  assertNonNegativeSafeInteger(reserveTokens, 'reserveTokens')
  assertNonNegativeSafeInteger(modelMaxOutputTokens, 'modelMaxOutputTokens')
  const reserveCap = Number((BigInt(reserveTokens) * 4n) / 5n)
  const windowShare = Number.isFinite(contextWindow) && contextWindow > 0
    ? Math.floor(contextWindow / 8)
    : 0
  return Math.min(Math.max(reserveCap, windowShare), modelMaxOutputTokens)
}
