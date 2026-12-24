/**
 * Wake delivery policy service (wakeRuntime).
 *
 * Event sources commit a SessionEvent first (`plugin:async/wake` via the
 * injected record writer), the pure async projection derives state, and
 * then the message is delivered: a busy Agent gets inject/steer without opening
 * a Turn; an idle Agent gets a followup wake, bounded by maxConsecutiveWakes
 * and restored when a user-authored message is claimed. Only whitelisted system
 * wake reasons may be delivered, and messages carry the dedicated wake
 * source kind so they never impersonate user input. Dedupe, backoff, metrics,
 * and silent-Turn metadata are per-instance and fully cleared on dispose.
 */

import { randomUUID } from 'node:crypto'
import { ASYNC_ERROR_CODES, createAsyncError, errorMessage } from './errors.js'
import { TURN_META_RECORD, WAKE_RECORD } from './projection.js'
import { canReadSessionEvents, readSessionEvents } from './session-events.js'

export const SYSTEM_WAKE_REASONS = Object.freeze([
  'monitor', 'background_task', 'job', 'task_report', 'self_reminder', 'cron', 'subagent',
])

/** System wake reasons that may finish a Turn without visible user-facing text. */
export const SILENCEABLE_WAKE_REASONS = Object.freeze([
  'monitor', 'background_task', 'job', 'task_report', 'self_reminder', 'cron', 'subagent',
])

const SYSTEM_REASON_SET = new Set(SYSTEM_WAKE_REASONS)
const SILENCEABLE_REASON_SET = new Set(SILENCEABLE_WAKE_REASONS)

/** Reasons that identify human input; a system wake must never claim them. */
const FORBIDDEN_SOURCE_KINDS = new Set(['user', 'user_answer', 'human', 'questionnaire'])

function normalizeText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function messageContentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function isUserAuthored(message) {
  const kind = message?.source?.kind
  return kind === 'user' || kind === 'user_answer'
}

/**
 * Derive the silent-Turn decision from committed Session events inside the
 * current Turn window. Pure and deterministic so replay/fork agree.
 * @param {readonly object[]} events - Session events in log order.
 * @param {number | undefined} turn - target turn number.
 * @returns {{ turn: number | undefined, wakeReasons: string[], consumedUserInput: boolean, visibleText: boolean, silent: boolean }}
 */
export function evaluateTurnSilence(events, turn) {
  let startIndex = -1
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/start' && (turn === undefined || event.data?.turn === turn)) {
      startIndex = index
      break
    }
  }
  const result = {
    turn,
    wakeReasons: [],
    consumedUserInput: false,
    visibleText: false,
    silent: false,
  }
  if (startIndex === -1) return result
  const reasons = []
  let consumedUserInput = false
  let visibleText = false
  for (const event of events.slice(startIndex)) {
    if (event?.type === 'user/message') {
      const source = event.data?.source
      if ((source?.kind === 'wake' || source?.kind === 'mcode-wake') && typeof source.wakeReason === 'string' && source.wakeReason !== '') {
        if (!reasons.includes(source.wakeReason)) reasons.push(source.wakeReason)
      }
      if (isUserAuthored(event.data)) consumedUserInput = true
    } else if (event?.type === 'assistant/message') {
      const content = event.data?.message?.content ?? event.data?.content
      if (messageContentText(content).trim().length > 0) visibleText = true
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
            visibleText = true
          }
        }
      }
    }
  }
  result.wakeReasons = reasons
  result.consumedUserInput = consumedUserInput
  result.visibleText = visibleText
  result.silent = reasons.length > 0
    && reasons.every((reason) => SILENCEABLE_REASON_SET.has(reason))
    && !consumedUserInput
    && !visibleText
  return result
}

function defaultCreateUserMessage(input) {
  return {
    id: 'msg-' + randomUUID(),
    role: 'user',
    content: Array.isArray(input.content) ? input.content.map((block) => ({ ...block })) : [],
    source: { ...input.source },
  }
}

function emptyMetrics() {
  return {
    delivered: 0,
    followup: 0,
    inject: 0,
    steer: 0,
    degraded: 0,
    deduped: 0,
    backoff: 0,
    noAgent: 0,
    rejected: 0,
    budgetResets: 0,
    silentTurns: 0,
  }
}

export class WakeService {
  constructor(options = {}) {
    const { ctx, cfg = {}, lifetime, probe, appendRecord, createUserMessage } = options
    if (ctx === undefined) throw new Error('WakeService requires ctx')
    this.ctx = ctx
    this.cfg = {
      maxConsecutiveWakes: Number.isSafeInteger(cfg.wakeMaxConsecutiveWakes) && cfg.wakeMaxConsecutiveWakes >= 0
        ? cfg.wakeMaxConsecutiveWakes
        : 5,
      dedupeWindowMs: Number.isSafeInteger(cfg.wakeDedupeWindowMs) && cfg.wakeDedupeWindowMs >= 0
        ? cfg.wakeDedupeWindowMs
        : 30000,
      backoffMs: Number.isSafeInteger(cfg.wakeBackoffMs) && cfg.wakeBackoffMs >= 0
        ? cfg.wakeBackoffMs
        : 0,
      silentTurns: cfg.silentTurns !== false,
    }
    this.lifetime = lifetime
    this.probe = typeof probe === 'function' ? probe : () => {}
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.appendRecord = typeof appendRecord === 'function' ? appendRecord : null
    this.createUserMessage = typeof createUserMessage === 'function' ? createUserMessage : defaultCreateUserMessage
    this.spentWakes = new WeakMap()
    /** @type {Map<string, Map<string, number>>} */
    this.dedupe = new Map()
    /** @type {Map<string, number>} */
    this.lastDeliveryAt = new Map()
    this.turnKeys = new Set()
    this.metrics = emptyMetrics()
    this.counter = 0
    this.disposed = false
  }

  /** Snapshot of per-instance metrics. */
  getMetrics() {
    return { ...this.metrics }
  }

  /** Diagnostics snapshot used by probes and tests. */
  stats() {
    let dedupeEntries = 0
    for (const entries of this.dedupe.values()) dedupeEntries += entries.size
    return {
      dedupeEntries,
      backoffEntries: this.lastDeliveryAt.size,
      trackedTurns: this.turnKeys.size,
      metrics: { ...this.metrics },
    }
  }

  /** Reset the idle-wake budget for one exact Agent (called on user claim). */
  resetBudget(agent) {
    if (agent === undefined || agent === null) return
    if (this.spentWakes.delete(agent)) this.metrics.budgetResets += 1
  }

  /** Claimed user-authored inbox input restores the wake budget. */
  onUserClaim(agent, message) {
    if (isUserAuthored(message)) this.resetBudget(agent)
  }

  /** Agent disposal drops its budget/backoff bookkeeping. */
  onAgentDisposed(agent) {
    if (agent !== undefined && agent !== null) {
      this.spentWakes.delete(agent)
      const id = agent.id === undefined ? undefined : String(agent.id)
      if (id !== undefined) this.lastDeliveryAt.delete(id)
    }
  }

  validateSource(options) {
    const reason = normalizeText(options?.reason)
    const sourceKind = normalizeText(options?.sourceKind ?? options?.reason)
    const forgedHint = options?.metadata?.source?.kind ?? options?.source?.kind
    const rejected = (detail) => {
      this.metrics.rejected += 1
      this.probe({
        event: 'wake-rejected',
        reason: reason ?? null,
        sourceKind: sourceKind ?? null,
        detail,
      })
      throw createAsyncError(
        'wakeRuntime refused the wake (WAKE_FORGED_SOURCE): ' + detail +
          '; system wakes must use a whitelisted system reason and may never impersonate user input',
        ASYNC_ERROR_CODES.WAKE_FORGED_SOURCE,
      )
    }
    if (reason === undefined || sourceKind === undefined) {
      rejected('wake reason and sourceKind are required')
    }
    if (FORBIDDEN_SOURCE_KINDS.has(reason) || FORBIDDEN_SOURCE_KINDS.has(sourceKind)) {
      rejected('source "' + (FORBIDDEN_SOURCE_KINDS.has(reason) ? reason : sourceKind) + '" is user-originated, not a system wake source')
    }
    if (typeof forgedHint === 'string' && (FORBIDDEN_SOURCE_KINDS.has(forgedHint) || !SYSTEM_REASON_SET.has(forgedHint))) {
      rejected('metadata.source.kind "' + forgedHint + '" is not a whitelisted system wake source')
    }
    if (!SYSTEM_REASON_SET.has(reason)) {
      rejected('wake reason "' + reason + '" is not in the system wake whitelist')
    }
    if (!SYSTEM_REASON_SET.has(sourceKind)) {
      rejected('wake sourceKind "' + sourceKind + '" is not in the system wake whitelist')
    }
    return { reason, sourceKind }
  }

  /**
   * Deliver one system wake. Source record precedes the actual Agent delivery.
   * @param {object} options
   * @returns {Promise<object>} delivery outcome summary.
   */
  async deliver(options = {}) {
    if (this.disposed) {
      throw createAsyncError('wakeRuntime is disposed because its plugin was unloaded', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
    if (this.lifetime?.aborted === true) {
      throw createAsyncError('wakeRuntime is unavailable because its plugin was unloaded', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.get !== 'function') {
      throw createAsyncError(
        'wakeRuntime requires the dsh agents service (ctx.agents); no live Agent registry is composed here',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    const { reason, sourceKind } = this.validateSource(options)
    const text = typeof options?.text === 'string' ? options.text.trim() : ''
    if (text === '') {
      throw createAsyncError('wakeRuntime requires non-empty text', ASYNC_ERROR_CODES.WAKE_INVALID)
    }
    let agent = options?.agent
    if (agent === undefined || agent === null) {
      const sessionId = options?.sessionId
      if (sessionId === undefined || sessionId === null) {
        throw createAsyncError('wakeRuntime requires an owner agent or sessionId', ASYNC_ERROR_CODES.WAKE_INVALID)
      }
      agent = agents.get(sessionId)
    }
    const now = this.now()
    const wakeId = 'wake-' + String(++this.counter) + '-' + String(now)
    const silentEligible = SILENCEABLE_REASON_SET.has(reason)
    const dedupeKey = normalizeText(options?.dedupeKey)
    if (agent === undefined || agent === null || agents.get(agent.id) !== agent) {
      this.metrics.noAgent += 1
      this.probe({
        event: 'wake-no-agent',
        wakeId,
        reason,
        sourceKind,
        sessionId: options?.sessionId === undefined ? null : String(options.sessionId),
      })
      return {
        wakeId,
        reason,
        sourceKind,
        outcome: 'no-agent',
        delivery: 'no-agent',
        silentEligible,
      }
    }
    const session = agent.session
    if (session === undefined || session === null) {
      throw createAsyncError('wakeRuntime owner agent has no Session', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
    const sessionId = String(agent.id)
    if (dedupeKey !== undefined && this.cfg.dedupeWindowMs > 0) {
      const entries = this.dedupe.get(sessionId)
      const at = entries?.get(dedupeKey)
      if (at !== undefined && now - at < this.cfg.dedupeWindowMs) {
        return this.recordOutcome({
          agent,
          wakeId,
          reason,
          sourceKind,
          outcome: 'deduped',
          delivery: 'deduped',
          messageId: null,
          dedupeKey,
          sourceEventSeq: options?.sourceEventSeq ?? null,
          silentEligible,
          at: now,
        })
      }
    }
    const lastAt = this.lastDeliveryAt.get(sessionId)
    if (this.cfg.backoffMs > 0 && lastAt !== undefined && now - lastAt < this.cfg.backoffMs) {
      return this.recordOutcome({
        agent,
        wakeId,
        reason,
        sourceKind,
        outcome: 'backoff',
        delivery: 'backoff',
        messageId: null,
        dedupeKey: dedupeKey ?? null,
        sourceEventSeq: options?.sourceEventSeq ?? null,
        silentEligible,
        at: now,
      })
    }
    let outcome
    let delivery
    let budgetExhausted = false
    if (agent.status !== 'idle') {
      const busyDelivery = options?.busyDelivery === 'steer' ? 'steer' : 'inject'
      outcome = busyDelivery
      delivery = busyDelivery
    } else {
      const spent = this.spentWakes.get(agent) ?? 0
      if (spent >= this.cfg.maxConsecutiveWakes) {
        outcome = 'degraded'
        delivery = 'inject'
        budgetExhausted = true
      } else {
        outcome = 'followup'
        delivery = 'followup'
        this.spentWakes.set(agent, spent + 1)
      }
    }
    const message = this.createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'wake',
        wakeReason: reason,
        originSourceKind: sourceKind,
        silentEligible,
        ...(dedupeKey === undefined ? {} : { dedupeKey }),
        ...(options?.sourceEventSeq === undefined || options.sourceEventSeq === null ? {} : { sourceEventSeq: options.sourceEventSeq }),
      },
    })
    const messageId = typeof message?.id === 'string' ? message.id : null
    const result = this.recordOutcome({
      agent,
      wakeId,
      reason,
      sourceKind,
      outcome,
      delivery,
      messageId,
      dedupeKey: dedupeKey ?? null,
      sourceEventSeq: options?.sourceEventSeq ?? null,
      silentEligible,
      at: now,
      budgetExhausted,
    })
    if (delivery === 'followup') agent.followup(message)
    else if (delivery === 'steer') agent.steer(message)
    else agent.inject(message)
    // Counters for delivered/suppressed outcomes are incremented inside recordOutcome.
    if (dedupeKey !== undefined) {
      let entries = this.dedupe.get(sessionId)
      if (entries === undefined) {
        entries = new Map()
        this.dedupe.set(sessionId, entries)
      }
      entries.set(dedupeKey, now)
    }
    this.lastDeliveryAt.set(sessionId, now)
    return { ...result, messageId: messageId ?? undefined, budgetExhausted }
  }

  recordOutcome(input) {
    const { agent, wakeId, reason, sourceKind, outcome, delivery, messageId, dedupeKey, sourceEventSeq, silentEligible, at, budgetExhausted } = input
    const payload = {
      version: 1,
      wakeId,
      reason,
      sourceKind,
      outcome,
      delivery,
      messageId: messageId ?? null,
      dedupeKey: dedupeKey ?? null,
      sourceEventSeq: sourceEventSeq ?? null,
      silentEligible,
      at,
    }
    let recordSeq = null
    if (this.appendRecord !== null) {
      recordSeq = this.appendRecord(agent.session, WAKE_RECORD, payload)
    }
    if (outcome !== 'deduped' && outcome !== 'backoff' && outcome !== 'no-agent') {
      this.metrics.delivered += 1
    }
    if (outcome === 'followup') this.metrics.followup += 1
    else if (outcome === 'inject') this.metrics.inject += 1
    else if (outcome === 'steer') this.metrics.steer += 1
    else if (outcome === 'degraded') this.metrics.degraded += 1
    else if (outcome === 'deduped') this.metrics.deduped += 1
    else if (outcome === 'backoff') this.metrics.backoff += 1
    else if (outcome === 'no-agent') this.metrics.noAgent += 1
    this.probe({
      event: outcome === 'deduped' || outcome === 'backoff' ? 'wake-suppressed' : 'wake-deliver',
      wakeId,
      sessionId: String(agent.id),
      reason,
      sourceKind,
      outcome,
      delivery,
      messageId,
      dedupeKey,
      sourceEventSeq,
      recordType: WAKE_RECORD,
      recordSeq,
      silentEligible,
      budgetExhausted: budgetExhausted === true,
    })
    return {
      wakeId,
      reason,
      sourceKind,
      outcome,
      delivery,
      recordSeq,
      silentEligible,
      dedupeKey: dedupeKey ?? undefined,
    }
  }

  /** Record silent-Turn metadata when a wake-injected Turn stops. */
  async onTurnStopping(payload) {
    if (!this.cfg.silentTurns) return
    const agent = payload?.agent
    const session = agent?.session
    if (!canReadSessionEvents(session)) return
    const turn = payload?.turn
    const key = String(session.id) + ':' + String(turn)
    if (this.turnKeys.has(key)) return
    let events
    try {
      events = await readSessionEvents(session)
    } catch (error) {
      this.probe({ event: 'turn-meta-error', sessionId: String(session.id), turn: turn ?? null, reason: errorMessage(error) })
      return
    }
    const facts = evaluateTurnSilence(events, turn)
    if (facts.wakeReasons.length === 0) return
    this.turnKeys.add(key)
    const silent = facts.silent && payload?.signal?.aborted !== true
    const at = this.now()
    const record = {
      version: 1,
      turn: facts.turn,
      silent,
      wakeReasons: facts.wakeReasons,
      consumedUserInput: facts.consumedUserInput,
      visibleText: facts.visibleText,
      at,
    }
    let recordSeq = null
    try {
      if (this.appendRecord !== null) {
        recordSeq = this.appendRecord(session, TURN_META_RECORD, record)
      }
      if (silent) this.metrics.silentTurns += 1
    } catch (error) {
      this.probe({
        event: 'turn-meta-error',
        sessionId: String(session.id),
        turn: turn ?? null,
        reason: errorMessage(error),
      })
      return
    }
    this.probe({
      event: 'turn-meta',
      sessionId: String(session.id),
      turn: turn ?? null,
      silent,
      wakeReasons: facts.wakeReasons,
      consumedUserInput: facts.consumedUserInput,
      visibleText: facts.visibleText,
      recordType: TURN_META_RECORD,
      recordSeq,
    })
  }

  /** Clear all per-instance state; idempotent. */
  dispose() {
    if (this.disposed) return this.stats()
    this.disposed = true
    this.spentWakes = new WeakMap()
    this.dedupe.clear()
    this.lastDeliveryAt.clear()
    this.turnKeys.clear()
    return this.stats()
  }
}
