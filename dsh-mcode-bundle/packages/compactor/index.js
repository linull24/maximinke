/**
 * dsh-plugin-mcode-compactor — Step 1 context-compaction projection and
 * replay-aware compaction transaction for dsh.
 *
 * The plugin registers the pure `mcode.compaction` projection on
 * `ctx.sessionProjections`, listens on `agent/pre-step`, applies the
 * C - O - R - S budget, summarizes with the dead-end-preserving checkpoint
 * protocol, and commits a replayable compaction transaction:
 *
 *   compaction/start -> compaction/summary -> user/message (replace) ->
 *   compaction/end -> plugin:mcode/compaction-committed (ignorable state record)
 *
 * The logical event name from the design is `mcode/compaction-committed`.
 * dsh 0.3 requires unknown durable events to carry `ignorable: true`, and its
 * exported plugin-record carrier writes informational state under the
 * `plugin:` namespace; the projection folds both names, while production
 * writes the durable ignorable record so cold resume/uninstall replay works.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import z from '@deepseek-ai/schemastery'
import {
  checkpointMaxOutputTokens,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  DEFAULT_RESERVE_TOKENS,
  DEFAULT_SAFETY_MARGIN,
  resolveTokenBudget,
  shouldCompact,
} from './src/budget.js'
import { buildCheckpointUserMessage, frameSummary } from './src/prompt.js'
import {
  createCompactionProjectionDefinition,
  MCODE_COMPACTION_EVENT,
  MCODE_COMPACTION_RECORD,
} from './src/projection.js'

export const name = 'dsh-plugin-mcode-compactor'
export const inject = ['sessionProjections']

export const Config = z.object({
  /** Reserve budget R in the C - O - R - S compaction formula. */
  reserveTokens: z.natural().default(DEFAULT_RESERVE_TOKENS),
  /** Safety margin S in the C - O - R - S compaction formula. */
  safetyMargin: z.natural().default(DEFAULT_SAFETY_MARGIN),
  /** Checkpoint output cap; 0 derives from reserveTokens, window/8 and model cap. */
  maxSummaryTokens: z.natural().default(0),
  /** Fallback context window when routed model metadata omits capacity. */
  contextWindowFallback: z.natural().default(DEFAULT_CONTEXT_WINDOW_FALLBACK),
  /** Set false to keep the projection registered while disabling automatic triggers. */
  enabled: z.boolean().default(true),
  /** Verification-only JSONL probe file; empty performs no file I/O. */
  probeFile: z.string().default(''),
})

function normalizeConfig(config = {}) {
  const natural = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
  return {
    reserveTokens: natural(config?.reserveTokens, DEFAULT_RESERVE_TOKENS),
    safetyMargin: natural(config?.safetyMargin, DEFAULT_SAFETY_MARGIN),
    maxSummaryTokens: natural(config?.maxSummaryTokens, 0),
    contextWindowFallback: natural(config?.contextWindowFallback, DEFAULT_CONTEXT_WINDOW_FALLBACK),
    enabled: config?.enabled !== false,
    probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '',
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification diagnostics must never break a real turn.
  }
}

function hasOpenCompaction(session) {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type
    if (type === 'compaction/end') return false
    if (type === 'compaction/start') return true
  }
  return false
}

function selectWholeSurfaceRange(session, measurement) {
  const surfaceNodes = session.surface.nodes
  const pricedNodes = measurement?.nodes
  if (!Array.isArray(pricedNodes)) throw new Error('mcode-compactor: token meter returned no surface nodes')
  if (surfaceNodes.length !== pricedNodes.length
    || surfaceNodes.some((seq, index) => pricedNodes[index]?.seq !== seq)) {
    throw new Error('mcode-compactor: token-meter surface does not match the current session surface')
  }
  if (surfaceNodes.length === 0) return null
  const events = session.snapshotEvents()
  const head = events.find(event => event.seq === surfaceNodes[0])
  const startIdx = head?.type === 'system/message' ? 1 : 0
  const endIdx = surfaceNodes.length - 1
  if (startIdx > endIdx) return null
  const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1)
  if (shadowedSeqs.length === 0) return null
  const selectedNodes = pricedNodes.slice(startIdx, endIdx + 1)
  const heuristicTokens = selectedNodes.reduce(
    (sum, node) => sum + (Number.isFinite(node?.heuristicTokens) ? node.heuristicTokens : 0),
    0,
  )
  const routeTokens = selectedNodes.reduce(
    (sum, node) => sum + (Number.isFinite(node?.tokens) ? node.tokens : 0),
    0,
  )
  return {
    startIdx,
    endIdx,
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    shadowedSeqs: [...shadowedSeqs],
    heuristicTokens,
    routeTokens,
    surfaceLength: surfaceNodes.length,
  }
}

function assertRangeStable(session, selection) {
  const nodes = session.surface.nodes
  if (nodes.length !== selection.surfaceLength
    || nodes[selection.startIdx] !== selection.startSeq
    || nodes[selection.endIdx] !== selection.endSeq) {
    throw new Error('mcode-compactor: session surface changed during summarization')
  }
  for (let offset = 0; offset < selection.shadowedSeqs.length; offset += 1) {
    if (nodes[selection.startIdx + offset] !== selection.shadowedSeqs[offset]) {
      throw new Error('mcode-compactor: compacted range changed during summarization')
    }
  }
}

function buildSummarizationInput(session, selection) {
  const events = session.snapshotEvents()
  const bySeq = new Map(events.map(event => [event.seq, event]))
  const headEvent = bySeq.get(session.surface.nodes[0])
  const headMessage = headEvent?.type === 'system/message'
    ? session.deriveEventMessage(headEvent)
    : null
  const regionMessages = []
  for (const seq of selection.shadowedSeqs) {
    const event = bySeq.get(seq)
    if (event === undefined) throw new Error('mcode-compactor: compacted event ' + String(seq) + ' missing from log')
    const message = session.deriveEventMessage(event)
    if (message !== null && message !== undefined) regionMessages.push(message)
  }
  const header = session.requestHeader()
  let toolHistory
  try {
    toolHistory = session.toolHistory()
  } catch {
    toolHistory = undefined
  }
  return {
    messages: [
      ...(headMessage === null || headMessage === undefined ? [] : [headMessage]),
      ...regionMessages,
      buildCheckpointUserMessage(),
    ],
    tools: header?.tools,
    toolHistory,
  }
}

async function collectSummary(stream, signal) {
  const assembler = new BlockAssembler()
  for await (const chunk of stream) {
    if (signal?.aborted) throw new Error('mcode-compactor: summarization aborted')
    assembler.push(chunk)
  }
  const finish = assembler.finish
  if (finish.kind === 'error') {
    throw new Error(finish.failure?.message ?? 'mcode-compactor: summarization failed')
  }
  if (finish.kind === 'aborted') throw new Error('mcode-compactor: summarization aborted')
  const blocks = assembler.blocks()
  const text = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  if (text === '') throw new Error('mcode-compactor: summarization returned no text')
  return {
    text,
    summaryBlocks: [{ type: 'text', text }],
    rawBlocks: blocks.map(block => structuredClone(block)),
    usage: assembler.usage === undefined ? undefined : structuredClone(assembler.usage),
  }
}

function estimateFramedTokens(meter, message) {
  if (meter && typeof meter.estimateMessage === 'function') {
    return meter.estimateMessage(message)
  }
  const text = JSON.stringify(message)
  return Math.max(1, Math.ceil(text.length / 4))
}

function measureTokens(meter, session) {
  const measurement = meter.measure(session)
  return Number.isFinite(measurement?.totalTokens) ? measurement.totalTokens : 0
}

async function maybeCompact(options) {
  const { ctx, cfg, handle, inFlight, writeProbe, payload } = options
  const { agent, signal } = payload
  const session = agent.session
  const sessionId = String(session.id)
  if (inFlight.has(sessionId)) return
  if (hasOpenCompaction(session)) return

  const projectionState = handle.stateOf(session)
  const llm = ctx.get('llm')
  const meter = ctx.get('tokenMeter')
  if (llm === undefined || meter === undefined) return

  const header = session.requestHeader()
  const selection = payload.modelSelection ?? header?.config
  const provider = selection?.provider
  const model = selection?.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return

  const info = await llm.resolveModelInfo(provider, model, signal)
  const contextWindow = info?.context?.contextWindow
    ?? session.requestContext()?.contextWindow
    ?? cfg.contextWindowFallback
  const maxOutputTokens = header?.config?.maxTokens
    ?? agent.options?.maxTokens
    ?? info?.defaultMaxTokens
  const budget = resolveTokenBudget({
    contextWindow,
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    reserveTokens: cfg.reserveTokens,
    safetyMargin: cfg.safetyMargin,
  })

  const measurement = meter.measure(session)
  const usedTokens = Number.isFinite(measurement?.totalTokens) ? measurement.totalTokens : 0
  if (!shouldCompact(usedTokens, budget)) return

  const range = selectWholeSurfaceRange(session, measurement)
  if (range === null) return
  const summaryInput = buildSummarizationInput(session, range)
  const configuredSummaryMax = cfg.maxSummaryTokens > 0
    ? cfg.maxSummaryTokens
    : checkpointMaxOutputTokens(
      cfg.reserveTokens,
      maxOutputTokens ?? info?.defaultMaxTokens ?? contextWindow,
      contextWindow,
    )
  const summaryMaxTokens = Math.max(1, configuredSummaryMax || Math.floor(contextWindow / 8) || 1)

  inFlight.add(sessionId)
  try {
    const summaryOptions = {
      provider,
      model,
      messages: summaryInput.messages,
      ...(Array.isArray(summaryInput.tools) && summaryInput.tools.length > 0
        ? { tools: [...summaryInput.tools] }
        : {}),
      ...(summaryInput.toolHistory === undefined ? {} : { toolHistory: summaryInput.toolHistory }),
      maxTokens: summaryMaxTokens,
      signal,
      sessionId: session.id,
      purpose: 'compaction',
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    const raw = await collectSummary(llm.stream(summaryOptions), signal)
    if (signal?.aborted) return
    assertRangeStable(session, range)

    const compactionId = 'mcode-' + randomUUID()
    const checkpointMessage = createUserMessage({
      content: frameSummary(raw.text),
      source: { kind: 'mcode-compaction', compactionId },
    })
    const framedTokens = estimateFramedTokens(meter, checkpointMessage)
    if (framedTokens >= range.heuristicTokens) {
      writeProbe({
        event: 'compaction-skipped',
        sessionId,
        reason: 'summary-not-smaller',
        framedTokens,
        shadowedHeuristicTokens: range.heuristicTokens,
      })
      return
    }

    const turn = Number.isSafeInteger(payload.turn) ? payload.turn : null
    let startEvent
    let ended = false
    try {
      startEvent = session.append('compaction/start', { compactionId, turn })
      const summaryEvent = session.append('compaction/summary', {
        compactionId,
        summary: raw.summaryBlocks,
        rawOutput: raw.rawBlocks,
        llmStreamCall: true,
        shadowedRange: { start: range.startSeq, end: range.endSeq },
        shadowedSeqs: [...range.shadowedSeqs],
        shadowedTokenCount: range.heuristicTokens,
        provider,
        model,
        maxTokens: summaryMaxTokens,
        ...(raw.usage === undefined ? {} : { usage: raw.usage }),
      })
      const replacementEvent = session.append('user/message', checkpointMessage, {
        surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq },
        sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...range.shadowedSeqs],
      })
      session.append('compaction/end', { compactionId, turn })
      ended = true

      let tokensAfter = Math.max(0, Math.round(usedTokens - range.routeTokens + framedTokens))
      try {
        tokensAfter = Math.max(0, Math.round(measureTokens(meter, session)))
      } catch {
        // Keep the arithmetic estimate when the meter cannot read mid-transaction.
      }
      const statePayload = {
        summary: raw.text,
        cutSeq: range.endSeq,
        inheritedEventCount: Number(session.inheritedEventCount) || 0,
        compactionId,
        summarySeq: replacementEvent.seq,
        shadowedRange: { start: range.startSeq, end: range.endSeq },
        shadowedSeqs: [...range.shadowedSeqs],
        tokensBefore: Math.max(0, Math.round(usedTokens)),
        tokensAfter,
        provider,
        model,
      }
      const recordSeq = appendPluginRecord(session, MCODE_COMPACTION_RECORD, statePayload)
      const stateAfter = handle.stateOf(session)
      writeProbe({
        event: 'compacted',
        sessionId,
        compactionId,
        recordType: MCODE_COMPACTION_RECORD,
        logicalEvent: MCODE_COMPACTION_EVENT,
        recordSeq,
        summarySeq: replacementEvent.seq,
        shadowedRange: statePayload.shadowedRange,
        shadowedSeqs: statePayload.shadowedSeqs,
        tokensBefore: statePayload.tokensBefore,
        tokensAfter,
        projectionSummaryPresent: stateAfter.summary !== null,
        projectionCutSeq: stateAfter.cutSeq,
        projectionInheritedEventCount: stateAfter.inheritedEventCount,
      })
    } catch (error) {
      if (startEvent !== undefined && !ended) {
        try {
          session.append('compaction/end', {
            compactionId,
            turn,
            error: errorMessage(error),
          })
        } catch {
          // Preserve the original failure; the unmatched start remains detectable.
        }
      }
      throw error
    }
  } finally {
    inFlight.delete(sessionId)
  }
}

/**
 * Mount the compactor: register the pure projection and wrap the pre-step
 * waterfall with a budgeted compaction pass. All listeners are effect-owned.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin config.
 */
export async function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const handle = await ctx.sessionProjections.register(createCompactionProjectionDefinition())
  const inFlight = new Set()
  let disposed = false
  writeProbe(cfg.probeFile, { event: 'apply' })
  ctx.effect(function* () {
    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (!cfg.enabled || payload?.signal?.aborted) return next()
      try {
        writeProbe(cfg.probeFile, { event: 'pre-step', sessionId: String(payload.agent.session.id), turn: payload.turn, step: payload.step })
        await maybeCompact({ ctx, cfg, handle, inFlight, writeProbe: record => writeProbe(cfg.probeFile, record), payload })
      } catch (error) {
        const message = errorMessage(error)
        writeProbe(cfg.probeFile, { event: 'compaction-skipped', sessionId: String(payload?.agent?.session?.id ?? ''), reason: message })
        try {
          ctx.logger?.('dsh-plugin-mcode-compactor')?.warn?.(message)
        } catch {
          // Logging is diagnostic only.
        }
      }
      return next()
    })
    yield ctx.on('session/disposed', (session) => {
      inFlight.delete(String(session?.id ?? ''))
    })
    yield () => {
      if (disposed) return
      disposed = true
      inFlight.clear()
      writeProbe(cfg.probeFile, { event: 'dispose' })
    }
  }, 'dsh-plugin-mcode-compactor reversible effects')
}
