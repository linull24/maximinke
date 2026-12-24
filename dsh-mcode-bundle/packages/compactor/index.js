/**
 * dsh-plugin-compactor — Step 1 context-compaction projection and
 * replay-aware compaction transaction for dsh.
 *
 * The plugin registers the pure `compaction` projection on
 * `ctx.sessionProjections`, listens on `agent/pre-step` for pressure and on
 * `agent/request-finish` for provider-confirmed context overflow, applies
 * upstream's C - O - R - S budget (outputFloor, 95% line, MiniMax-M3 90% line),
 * retains a recent ~20k token tail, summarizes with the dead-end-preserving
 * checkpoint protocol plus verified recent user queries, and commits a
 * replayable compaction transaction:
 *
 *   compaction/start -> compaction/summary -> user/message (replace) ->
 *   compaction/end -> plugin:compactor/compaction-committed (ignorable state record)
 *
 * The logical event name is `compactor/compaction-committed`; legacy names remain accepted.
 * dsh 0.4 requires unknown durable events to carry `ignorable: true`, and its
 * exported plugin-record carrier writes informational state under the
 * `plugin:` namespace; the projection folds both names, while production
 * writes the durable ignorable record so cold resume/uninstall replay works.
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { BlockAssembler, CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { compactCheckpointSource } from '@deepseek-ai/dsh-compaction'
import z from '@deepseek-ai/schemastery'
import {
  checkpointMaxOutputTokens,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  DEFAULT_KEEP_RECENT_TOKENS,
  DEFAULT_MIN_MESSAGES_TO_COMPACT,
  DEFAULT_RESERVE_TOKENS,
  DEFAULT_SAFETY_MARGIN,
  resolveTokenBudget,
  shouldCompact,
} from './src/budget.js'
import { selectCompactionRange } from './src/selection.js'
import {
  buildCheckpointUserMessage,
  collectRecentUserQueries,
  frameSummary,
} from './src/prompt.js'
import {
  createCompactionProjectionDefinition,
  COMPACTION_EVENT,
  COMPACTION_RECORD,
} from './src/projection.js'

export const name = 'dsh-plugin-compactor'
export const inject = ['sessionProjections']

export const Config = z.object({
  /** Reserve budget R in the C - O - R - S compaction formula. */
  reserveTokens: z.natural().default(DEFAULT_RESERVE_TOKENS),
  /** Safety margin S in the C - O - R - S compaction formula. */
  safetyMargin: z.natural().default(DEFAULT_SAFETY_MARGIN),
  /** Recent conversation tail kept verbatim (upstream keepRecentTokens default 20,000). */
  keepRecentTokens: z.natural().default(DEFAULT_KEEP_RECENT_TOKENS),
  /** Minimum compactable messages before an automatic pressure trigger. */
  minMessagesToCompact: z.natural().default(DEFAULT_MIN_MESSAGES_TO_COMPACT),
  /** Provider-confirmed overflow retries per successful request sequence. */
  maxOverflowRetries: z.natural().default(1),
  /** Optional lowering trigger: a window ratio in (0, 1] or absolute token count; 0 unsets. */
  compactionTriggerAt: z.number().default(0),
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
  const rawTrigger = config?.compactionTriggerAt
  return {
    reserveTokens: natural(config?.reserveTokens, DEFAULT_RESERVE_TOKENS),
    safetyMargin: natural(config?.safetyMargin, DEFAULT_SAFETY_MARGIN),
    keepRecentTokens: natural(config?.keepRecentTokens, DEFAULT_KEEP_RECENT_TOKENS),
    minMessagesToCompact: natural(config?.minMessagesToCompact, DEFAULT_MIN_MESSAGES_TO_COMPACT),
    maxOverflowRetries: natural(config?.maxOverflowRetries, 1),
    compactionTriggerAt: typeof rawTrigger === 'number' && Number.isFinite(rawTrigger) && rawTrigger > 0
      ? rawTrigger
      : undefined,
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
    // dsh 0.4 compaction-basic treats an unmatched start before the latest
    // constructor seed boundary as ended history, not a live lock.
    if (type === 'session/end-seed') return false
    if (type === 'compaction/start') return true
  }
  return false
}

function assertRangeStable(session, selection) {
  const nodes = session.surface.nodes
  if (nodes.length !== selection.surfaceLength
    || nodes[selection.startIdx] !== selection.startSeq
    || nodes[selection.endIdx] !== selection.endSeq) {
    throw new Error('compactor: session surface changed during summarization')
  }
  for (let offset = 0; offset < selection.shadowedSeqs.length; offset += 1) {
    if (nodes[selection.startIdx + offset] !== selection.shadowedSeqs[offset]) {
      throw new Error('compactor: compacted range changed during summarization')
    }
  }
}

function surfaceMessageEntries(session) {
  const events = session.snapshotEvents()
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const entries = []
  for (const seq of session.surface.nodes) {
    const event = bySeq.get(seq)
    if (event === undefined) throw new Error('compactor: surface event ' + String(seq) + ' missing from log')
    const message = session.deriveEventMessage(event)
    if (message === null || message === undefined) continue
    entries.push({ message, timestampMs: event.time })
  }
  return entries
}

function collectSessionRecentQueries(session) {
  return collectRecentUserQueries(surfaceMessageEntries(session))
}

function buildSummarizationInput(session, selection) {
  const events = session.snapshotEvents()
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const headEvent = bySeq.get(session.surface.nodes[0])
  const headMessage = headEvent?.type === 'system/message'
    ? session.deriveEventMessage(headEvent)
    : null
  const regionMessages = []
  for (const seq of selection.shadowedSeqs) {
    const event = bySeq.get(seq)
    if (event === undefined) throw new Error('compactor: compacted event ' + String(seq) + ' missing from log')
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
    if (signal?.aborted) throw new Error('compactor: summarization aborted')
    assembler.push(chunk)
  }
  const finish = assembler.finish
  if (finish.kind === 'error') {
    throw new Error(finish.failure?.message ?? 'compactor: summarization failed')
  }
  if (finish.kind === 'aborted') throw new Error('compactor: summarization aborted')
  // dsh 0.4 fail-closed summary handling: a reply truncated at the token cap
  // is an incomplete checkpoint, not a usable summary.
  if (finish.kind === 'max-tokens') throw new Error('compactor: summarization truncated at maxTokens')
  const blocks = assembler.blocks()
  const text = blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  if (text === '') throw new Error('compactor: summarization returned no text')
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

function hasCompactionRange(ctx, session) {
  const meter = ctx.get('tokenMeter')
  if (meter === undefined) return false
  try {
    return selectCompactionRange(session, meter.measure(session), { keepRecentTokens: 0 }) !== null
  } catch {
    return false
  }
}

async function maybeCompact(options) {
  const { ctx, cfg, handle, inFlight, writeProbe, payload, trigger = 'pressure' } = options
  const { agent, signal } = payload
  const session = agent.session
  const sessionId = String(session.id)
  if (inFlight.has(sessionId)) return null
  if (hasOpenCompaction(session)) return null

  const llm = ctx.get('llm')
  const meter = ctx.get('tokenMeter')
  if (llm === undefined || meter === undefined) return null

  const header = session.requestHeader()
  // dsh 0.4 agent/request-finish carries the sent call config; agent/pre-step
  // carries the captured step selection.
  const selection = payload.modelSelection ?? payload.config ?? header?.config
  const provider = selection?.provider ?? header?.config?.provider
  const model = selection?.model ?? header?.config?.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return null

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
    modelId: model,
    ...(cfg.compactionTriggerAt === undefined ? {} : { compactionTriggerAt: cfg.compactionTriggerAt }),
  })

  const recovery = trigger === 'context-overflow'
  const measurement = meter.measure(session)
  const usedTokens = Number.isFinite(measurement?.totalTokens) ? measurement.totalTokens : 0
  if (!recovery) {
    const messageCount = surfaceMessageEntries(session)
      .filter((entry) => entry.message?.role !== 'system').length
    if (messageCount < cfg.minMessagesToCompact) return null
  }
  if (!shouldCompact(usedTokens, budget, { recovery })) return null

  const range = selectCompactionRange(session, measurement, {
    keepRecentTokens: recovery ? 0 : cfg.keepRecentTokens,
  })
  if (range === null) return null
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
      ...(selection?.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
    const raw = await collectSummary(llm.stream(summaryOptions), signal)
    if (signal?.aborted) return null
    assertRangeStable(session, range)

    const compactionId = 'compaction-' + randomUUID()
    const recentUserQueries = collectSessionRecentQueries(session)
    const checkpointMessage = createUserMessage({
      content: frameSummary(raw.text, { recentUserQueries }),
      // dsh 0.4 core recognizes checkpoint replacements by the
      // compact-checkpoint source kind; older compaction kinds remain folded.
      source: compactCheckpointSource(compactionId),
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
      return null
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
      const recordSeq = appendPluginRecord(session, COMPACTION_RECORD, statePayload)
      const stateAfter = handle.stateOf(session)
      writeProbe({
        event: 'compacted',
        sessionId,
        compactionId,
        trigger,
        recordType: COMPACTION_RECORD,
        logicalEvent: COMPACTION_EVENT,
        recordSeq,
        summarySeq: replacementEvent.seq,
        shadowedRange: statePayload.shadowedRange,
        shadowedSeqs: statePayload.shadowedSeqs,
        keptTailCount: range.keptCount,
        recentUserQueriesCount: recentUserQueries.length,
        tokensBefore: statePayload.tokensBefore,
        tokensAfter,
        projectionSummaryPresent: stateAfter.summary !== null,
        projectionCutSeq: stateAfter.cutSeq,
        projectionInheritedEventCount: stateAfter.inheritedEventCount,
      })
      return {
        committed: true,
        compactionId,
        shadowedRange: statePayload.shadowedRange,
        shadowedSeqs: statePayload.shadowedSeqs,
        tokensBefore: statePayload.tokensBefore,
        tokensAfter,
      }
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
 * Mount the compactor: register the pure projection and wrap the pre-step and
 * request-finish waterfalls with budgeted compaction paths. All listeners are
 * effect-owned.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin config.
 */
export async function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const handle = await ctx.sessionProjections.register(createCompactionProjectionDefinition())
  const inFlight = new Set()
  const overflowRetries = new Map()
  let disposed = false
  writeProbe(cfg.probeFile, { event: 'apply' })
  ctx.effect(function* () {
    yield ctx.on('agent/pre-step', async (payload, next) => {
      if (!cfg.enabled || payload?.signal?.aborted) return next()
      try {
        writeProbe(cfg.probeFile, { event: 'pre-step', sessionId: String(payload.agent.session.id), turn: payload.turn, step: payload.step })
        await maybeCompact({
          ctx,
          cfg,
          handle,
          inFlight,
          writeProbe: record => writeProbe(cfg.probeFile, record),
          payload,
          trigger: 'pressure',
        })
      } catch (error) {
        const message = errorMessage(error)
        writeProbe(cfg.probeFile, {
          event: 'compaction-skipped',
          sessionId: String(payload?.agent?.session?.id ?? ''),
          reason: message,
        })
        try {
          ctx.logger?.('dsh-plugin-compactor')?.warn?.(message)
        } catch {
          // Logging is diagnostic only.
        }
      }
      return next()
    })

    // Provider-confirmed context overflow or a reply cut at an output cap the
    // runtime lowered to fit the window: compact regardless of the ordinary
    // threshold and retained-tail policy, then retry only when the surface
    // replacement generation advanced (dsh 0.4 compaction-basic request-finish
    // recovery seam). A failed attempt is already logged before this listener,
    // so its compaction lands inline; a max-tokens attempt is logged after this
    // listener runs, so its compaction lands in beforeResend to keep the
    // discarded attempt ahead of the compaction events.
    yield ctx.on('agent/request-finish', async (payload, next) => {
      if (!cfg.enabled || payload?.signal?.aborted) return next()
      const reason = payload?.reason
      const cut = reason?.kind === 'max-tokens' && reason.maxTokens !== undefined
      const overflowed = (reason?.kind === 'error' || reason?.kind === 'aborted')
        && reason.failure?.code === CONTEXT_WINDOW_EXCEEDED_CODE
      if (!cut && !overflowed) return next()
      const session = payload?.agent?.session
      if (session?.id === undefined) return next()
      const sessionId = String(session.id)
      const retries = overflowRetries.get(sessionId) ?? 0
      if (retries >= cfg.maxOverflowRetries) return next()
      const recover = async () => {
        const generation = Number(session.surface?.replaceGeneration) || 0
        let result = null
        try {
          result = await maybeCompact({
            ctx,
            cfg,
            handle,
            inFlight,
            writeProbe: record => writeProbe(cfg.probeFile, record),
            payload,
            trigger: 'context-overflow',
          })
        } catch (error) {
          const advanced = (Number(session.surface?.replaceGeneration) || 0) > generation
          writeProbe(cfg.probeFile, {
            event: 'overflow-recovery-failed',
            sessionId,
            reason: errorMessage(error),
            surfaceAdvanced: advanced,
          })
          return advanced
        }
        if (payload?.signal?.aborted) return false
        const advanced = (Number(session.surface?.replaceGeneration) || 0) > generation
        return result?.committed === true || advanced
      }
      if (cut) {
        // A lowered output cap cut this reply. Send it again once, with the
        // compaction in beforeResend whether or not recovery makes progress,
        // unless no safe balanced range exists to compact and retry.
        if (!hasCompactionRange(ctx, session)) return next()
        overflowRetries.set(sessionId, retries + 1)
        return { kind: 'retry', beforeResend: async () => { await recover() } }
      }
      if (!await recover()) return next()
      overflowRetries.set(sessionId, retries + 1)
      writeProbe(cfg.probeFile, {
        event: 'overflow-recovery-retry',
        sessionId,
        retries: retries + 1,
        surfaceAdvanced: true,
      })
      return { kind: 'retry' }
    })

    yield ctx.on('session/event', (session, event) => {
      if (session?.id === undefined) return
      if (event?.type === 'assistant/message') {
        overflowRetries.delete(String(session.id))
      }
    })

    // dsh 0.4 compaction-basic resets overflow recovery when an agent returns
    // to idle; align the per-session counter with that boundary as well.
    yield ctx.on('agent/status', (payload) => {
      if (payload?.status === 'idle' && payload?.agent?.session?.id !== undefined) {
        overflowRetries.delete(String(payload.agent.session.id))
      }
    })

    yield ctx.on('session/disposed', (session) => {
      const sessionId = String(session?.id ?? '')
      inFlight.delete(sessionId)
      overflowRetries.delete(sessionId)
    })

    yield () => {
      if (disposed) return
      disposed = true
      inFlight.clear()
      overflowRetries.clear()
      writeProbe(cfg.probeFile, { event: 'dispose' })
    }
  }, 'dsh-plugin-compactor reversible effects')
}
