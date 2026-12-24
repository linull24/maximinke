/**
 * Threshold policy for deferred tool search, aligned with upstream's MCP
 * disclosure planner:
 *
 * - candidates are only configured/plugin/on-demand tools; native and control
 *   tools are never candidates;
 * - a pool defers when candidate count exceeds the inline cap (64) OR the
 *   candidate definition tokens exceed the threshold;
 * - the threshold is the fixed 27,500-token defer budget capped by
 *   thresholdPct × context window when the window is known (upstream's
 *   ToolSearch-Bench Round 4 budget). A non-positive deferBudgetTokens turns
 *   the fixed budget off and leaves the ratio alone.
 */

import { isDeferredCandidate } from './view-policy.js'

export const DEFAULT_MIN_TOOL_COUNT = 64
export const DEFAULT_MAX_INLINE_CONFIGURED_TOOLS = 64
export const DEFAULT_MIN_DEFER_COUNT = 1
export const DEFAULT_SCHEMA_WINDOW_RATIO = 0.15
export const DEFAULT_THRESHOLD_PCT = 0.15
export const DEFAULT_DEFER_BUDGET_TOKENS = 27_500
export const DEFAULT_CONTEXT_WINDOW_FALLBACK = 1_000_000
export const DEFAULT_CHARS_PER_TOKEN = 4

/**
 * Estimate one tool definition's tokens as upstream does: about 4 ASCII
 * characters per token plus one token per non-ASCII code point (CJK tokenizes
 * near one token per character, so flat length/4 under-counts Chinese text).
 */
export function estimateToolDefinitionTokens(definition) {
  if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') return 0
  const text = JSON.stringify({
    name: definition.name,
    description: definition.description ?? '',
    parameters: definition.parameters ?? definition.schema ?? {},
  })
  let ascii = 0
  let other = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) ascii += 1
    else if (code < 0xdc00 || code > 0xdfff) other += 1
  }
  return Math.ceil(ascii / 4) + other
}

/** Raw JSON character length of tool definitions (diagnostic compatibility). */
export function schemaCharsOf(definitions) {
  let total = 0
  for (const definition of definitions ?? []) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') continue
    total += JSON.stringify({
      name: definition.name,
      description: definition.description ?? '',
      parameters: definition.parameters ?? definition.schema ?? {},
    }).length
  }
  return total
}

/** Estimate schema tokens for a list of tool definitions. */
export function estimateSchemaTokens(definitions) {
  let total = 0
  for (const definition of definitions ?? []) total += estimateToolDefinitionTokens(definition)
  return total
}

/**
 * Decide whether one tool view needs deferred tool search.
 * @param {{ definitions: readonly object[], candidates?: readonly object[], contextWindow?: number, minToolCount?: number, maxInlineTools?: number, maxInlineConfiguredTools?: number, minDeferCount?: number, schemaWindowRatio?: number, thresholdPct?: number, deferBudgetTokens?: number | null }} input
 */
export function evaluateToolSearchNeed(input = {}) {
  const definitions = Array.isArray(input.definitions) ? input.definitions : []
  const candidates = Array.isArray(input.candidates)
    ? input.candidates.filter(isDeferredCandidate)
    : definitions.filter(isDeferredCandidate)
  const maxInlineToolsRaw = input.maxInlineTools ?? input.maxInlineConfiguredTools ?? input.minToolCount
  const maxInlineTools = Number.isSafeInteger(maxInlineToolsRaw) && maxInlineToolsRaw >= 0
    ? maxInlineToolsRaw
    : DEFAULT_MAX_INLINE_CONFIGURED_TOOLS
  const minDeferCount = Number.isSafeInteger(input.minDeferCount) && input.minDeferCount >= 0
    ? input.minDeferCount
    : DEFAULT_MIN_DEFER_COUNT
  const thresholdPctRaw = input.thresholdPct ?? input.schemaWindowRatio
  const thresholdPct = typeof thresholdPctRaw === 'number' && Number.isFinite(thresholdPctRaw) && thresholdPctRaw >= 0
    ? thresholdPctRaw
    : DEFAULT_THRESHOLD_PCT
  const contextWindow = Number.isFinite(input.contextWindow) && input.contextWindow > 0
    ? input.contextWindow
    : DEFAULT_CONTEXT_WINDOW_FALLBACK
  const rawBudget = input.deferBudgetTokens
  const budgetTokens = rawBudget === 0 || rawBudget === null
    ? undefined
    : typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
      ? rawBudget
      : DEFAULT_DEFER_BUDGET_TOKENS
  const ratioTokens = thresholdPct * contextWindow
  const thresholdTokens = budgetTokens === undefined
    ? ratioTokens
    : ratioTokens > 0 ? Math.min(budgetTokens, ratioTokens) : budgetTokens
  const candidateCount = candidates.length
  const schemaChars = schemaCharsOf(candidates)
  const schemaTokens = estimateSchemaTokens(candidates)
  const eligible = candidateCount >= minDeferCount
  const byToolCount = candidateCount > maxInlineTools
  const bySchemaWindow = schemaTokens > thresholdTokens
  const triggered = eligible && (byToolCount || bySchemaWindow)
  return {
    triggered,
    reason: !triggered ? null : byToolCount ? 'tool-count' : 'schema-window',
    candidateCount,
    toolCount: candidateCount,
    schemaChars,
    schemaTokens,
    estTokens: schemaTokens,
    contextWindow,
    thresholdTokens,
    ratioTokens,
    budgetTokens: budgetTokens ?? null,
    minDeferCount,
    maxInlineTools,
    minToolCount: maxInlineTools,
    schemaWindowRatio: thresholdPct,
    thresholdPct,
    byToolCount,
    bySchemaWindow,
    eligible,
  }
}
