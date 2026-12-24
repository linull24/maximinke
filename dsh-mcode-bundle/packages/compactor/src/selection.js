/**
 * Compaction range selection aligned with upstream's retained-tail policy and
 * dsh's balanced tool-call/result cuts.
 *
 * The selected range starts at the first non-system surface node and ends
 * before the recent tail retained verbatim. The tail holds at least
 * keepRecentTokens (upstream default 20,000), and the cut never splits an
 * assistant tool-call from its tool results. Overflow recovery passes
 * keepRecentTokens = 0, keeping only the newest balanced unit so it can force
 * the maximal head reduction.
 */

import { DEFAULT_KEEP_RECENT_TOKENS } from './budget.js'

function eventDelta(event) {
  if (event?.type === 'assistant/message') {
    const content = event.data?.message?.content ?? event.data?.content
    if (!Array.isArray(content)) return 0
    let count = 0
    for (const block of content) {
      if (block?.type === 'tool-call') count += 1
    }
    return count
  }
  if (event?.type === 'tool/result' || event?.type === 'tool-result') return -1
  return 0
}

/**
 * Compute balanced cuts before every surface node (and after the tail).
 * @param {object} session
 * @returns {boolean[]}
 */
export function computeBalancedCuts(session) {
  const surfaceNodes = session.surface?.nodes ?? []
  const events = session.snapshotEvents?.() ?? []
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const cuts = new Array(surfaceNodes.length + 1).fill(true)
  let open = 0
  for (let index = 0; index < surfaceNodes.length; index += 1) {
    const event = bySeq.get(surfaceNodes[index])
    open += eventDelta(event)
    if (open < 0) {
      throw new Error('compactor: tool result at surface seq ' + String(surfaceNodes[index]) + ' has no matching tool call')
    }
    cuts[index + 1] = open === 0
  }
  return cuts
}

/**
 * Resolve the next range starting at the first non-system surface node while
 * retaining a priced recent tail. Returns null when no safe reduction exists.
 * @param {object} session
 * @param {{ nodes?: any[], totalTokens?: number }} measurement
 * @param {{ keepRecentTokens?: number }} [options]
 */
export function selectCompactionRange(session, measurement, options = {}) {
  const keepRecentTokens = Number.isSafeInteger(options.keepRecentTokens) && options.keepRecentTokens >= 0
    ? options.keepRecentTokens
    : DEFAULT_KEEP_RECENT_TOKENS
  const surfaceNodes = session.surface?.nodes ?? []
  const pricedNodes = measurement?.nodes
  if (!Array.isArray(pricedNodes)) throw new Error('compactor: token meter returned no surface nodes')
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => pricedNodes[index]?.seq !== seq)) {
    throw new Error('compactor: token-meter surface does not match the current session surface')
  }
  if (surfaceNodes.length === 0) return null
  const events = session.snapshotEvents?.() ?? []
  const head = events.find((event) => event.seq === surfaceNodes[0])
  const firstIdx = head?.type === 'system/message' ? 1 : 0
  if (firstIdx >= surfaceNodes.length) return null

  let accumulated = 0
  let keepFromIdx = surfaceNodes.length
  for (let index = surfaceNodes.length - 1; index >= 0; index -= 1) {
    const node = pricedNodes[index]
    const tokens = Number.isFinite(node?.tokens)
      ? node.tokens
      : Number.isFinite(node?.heuristicTokens) ? node.heuristicTokens : 0
    accumulated += tokens
    keepFromIdx = index
    if (accumulated >= keepRecentTokens) break
  }
  if (keepFromIdx <= firstIdx) return null

  const cuts = computeBalancedCuts(session)
  while (keepFromIdx > firstIdx && cuts[keepFromIdx] !== true) {
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  const shadowedSeqs = surfaceNodes.slice(firstIdx, keepFromIdx)
  if (shadowedSeqs.length === 0) return null
  const selectedNodes = pricedNodes.slice(firstIdx, keepFromIdx)
  let heuristicTokens = 0
  let routeTokens = 0
  for (const node of selectedNodes) {
    if (Number.isFinite(node?.heuristicTokens)) heuristicTokens += node.heuristicTokens
    if (Number.isFinite(node?.tokens)) routeTokens += node.tokens
  }
  return {
    startIdx: firstIdx,
    endIdx: keepFromIdx - 1,
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs: [...shadowedSeqs],
    heuristicTokens,
    routeTokens,
    surfaceLength: surfaceNodes.length,
    keptFromIdx: keepFromIdx,
    keptCount: surfaceNodes.length - keepFromIdx,
  }
}
