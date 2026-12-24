/**
 * Token budget arithmetic adapted from upstream's context-manager budget model.
 *
 * C = model context window,
 * O = configured request output (capped at a quarter of the window for the
 *     automatic trigger),
 * R = reserveTokens,
 * S = safetyMargin.
 *
 * Provider admission mirrors upstream's provider-budget.ts: the effective output
 * reservation is the output floor (configured output capped at reserveTokens),
 * and the hard input limit is min(floor(0.95 * C), C - R, C - O-floor - S).
 * The automatic trigger is the 95% line of the room left after the configured
 * output reserve, capped by providerInputLimit; MiniMax-M3's 512K/1M product
 * modes use the 90% special line from settings.ts. A configured trigger may
 * only lower the built-in automatic trigger.
 *
 * Derived from the MIT-licensed MiniMax Code context-manager budget; see
 * repository NOTICE.md.
 */

export const DEFAULT_RESERVE_TOKENS = 16_384
export const DEFAULT_SAFETY_MARGIN = 2_048
export const DEFAULT_CONTEXT_WINDOW_FALLBACK = 1_000_000
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000
export const DEFAULT_MIN_MESSAGES_TO_COMPACT = 4
export const PROVIDER_INPUT_RATIO = 0.95
export const AUTOMATIC_TRIGGER_PERCENT = 95
export const SPECIAL_TRIGGER_PERCENT = 90
export const SPECIAL_TRIGGER_MODEL = 'MiniMax-M3'
export const SPECIAL_TRIGGER_WINDOWS = [512_000, 1_000_000]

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

function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/** upstream provider-budget output floor: configured output capped at reserveTokens. */
export function outputFloor(configuredMaxOutputTokens, reserveTokens = DEFAULT_RESERVE_TOKENS) {
  assertNonNegativeSafeInteger(configuredMaxOutputTokens, 'configuredMaxOutputTokens')
  assertNonNegativeSafeInteger(reserveTokens, 'reserveTokens')
  return Math.min(configuredMaxOutputTokens, reserveTokens)
}

/** True for the product-defined 90% special line (MiniMax-M3 512K/1M modes). */
export function usesSpecialTriggerLine(modelId, contextWindow) {
  if (typeof modelId !== 'string' || modelId.length === 0) return false
  const base = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId
  return base === SPECIAL_TRIGGER_MODEL
    && SPECIAL_TRIGGER_WINDOWS.includes(contextWindow)
}

/**
 * Validate and resolve the user compaction trigger setting.
 * Accepts a window ratio in (0, 1] or an absolute token count above 1.
 * @param {number | undefined} value
 * @param {number} contextWindow
 * @returns {number | undefined}
 */
export function resolveConfiguredCompactionTrigger(value, contextWindow) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const valid = value <= 1 || Number.isSafeInteger(value)
  if (!valid) return undefined
  if (value > 1) return value
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return undefined
  return Math.max(1, Math.floor(contextWindow * value))
}

/**
 * Resolve upstream's compaction budget for one routed model.
 * @param {{ contextWindow: number, maxOutputTokens?: number, reserveTokens?: number, safetyMargin?: number, modelId?: string, compactionTriggerAt?: number }} input
 */
export function resolveTokenBudget(input) {
  const reserveTokens = input.reserveTokens ?? DEFAULT_RESERVE_TOKENS
  const safetyMargin = input.safetyMargin ?? DEFAULT_SAFETY_MARGIN
  assertPositiveSafeInteger(input.contextWindow, 'contextWindow')
  assertNonNegativeSafeInteger(reserveTokens, 'reserveTokens')
  assertNonNegativeSafeInteger(safetyMargin, 'safetyMargin')
  if (input.maxOutputTokens !== undefined) {
    assertNonNegativeSafeInteger(input.maxOutputTokens, 'maxOutputTokens')
  }
  const configuredOutput = positive(input.maxOutputTokens)
  const effectiveOutput = outputFloor(configuredOutput, reserveTokens)
  const providerInputLimit = Math.max(
    1,
    Math.min(
      Math.floor(input.contextWindow * PROVIDER_INPUT_RATIO),
      input.contextWindow - reserveTokens,
      input.contextWindow - effectiveOutput - safetyMargin,
    ),
  )
  // The automatic trigger reserves the configured output capped at a quarter of
  // the window and compacts at 95% of the remainder (upstream provider-budget.ts).
  const outputReserve = Math.min(configuredOutput, Math.floor(input.contextWindow / 4))
  const outputReservedTrigger = Math.floor(
    ((input.contextWindow - outputReserve) * AUTOMATIC_TRIGGER_PERCENT) / 100,
  )
  const builtInTrigger = Math.min(providerInputLimit, Math.max(1, outputReservedTrigger))
  const specialTrigger = usesSpecialTriggerLine(input.modelId, input.contextWindow)
    ? Math.floor((input.contextWindow * SPECIAL_TRIGGER_PERCENT) / 100)
    : undefined
  const baseTrigger = specialTrigger === undefined
    ? builtInTrigger
    : Math.min(providerInputLimit, Math.max(1, specialTrigger))
  const configuredTrigger = resolveConfiguredCompactionTrigger(input.compactionTriggerAt, input.contextWindow)
  const automaticTriggerAt = configuredTrigger === undefined
    ? baseTrigger
    : Math.min(baseTrigger, configuredTrigger)
  return {
    contextWindow: input.contextWindow,
    configuredOutputTokens: configuredOutput,
    outputFloor: effectiveOutput,
    outputReserve,
    reserveTokens,
    safetyMargin,
    providerInputLimit,
    builtInTriggerAt: builtInTrigger,
    specialTriggerAt: specialTrigger ?? null,
    configuredTriggerAt: configuredTrigger ?? null,
    automaticTriggerAt,
    triggerAt: automaticTriggerAt,
  }
}

/**
 * Whether current measured tokens have crossed the compaction trigger.
 * A provider-confirmed overflow (recovery) compacts regardless of the threshold.
 * @param {number} usedTokens
 * @param {{ triggerAt: number }} budget
 * @param {{ recovery?: boolean }} [options]
 */
export function shouldCompact(usedTokens, budget, options = {}) {
  if (options.recovery === true) return true
  return Number.isFinite(usedTokens) && usedTokens > budget.triggerAt
}

/**
 * Checkpoint output budget adapted from upstream's checkpoint-prompt helper:
 * reserves 4/5 of reserveTokens as floor, window/8 as share, capped by the
 * model's output limit.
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
