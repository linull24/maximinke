/**
 * Bounded wait service backing the wait tool and asyncRuntime.wait.
 *
 * The wait graph is per-service-instance (never module-global). Every wait has
 * a hard timeout (default 5 minutes, range 1 second - 1 hour; timeout is a
 * normal result), refuses self-wait and A->B->A cycles, checks already-reached
 * state before/alongside subscribing so pending work is never lost, does not
 * consume inbox messages, yields early to a user-authored steer on the calling
 * Session, and rejects with a cancellation error when the caller aborts or the
 * plugin unloads.
 */

import { ASYNC_ERROR_CODES, createAsyncError, errorMessage } from './errors.js'
import { canReadSessionEvents, readSessionEvents } from './session-events.js'
import { WaitGraph } from './wait-graph.js'

export const WAIT_KINDS = Object.freeze([
  'agent-idle', 'inbox', 'job', 'approval', 'question', 'monitor',
])

const TERMINAL_JOB_STATUSES = new Set(['completed', 'killed', 'failed'])
const INBOX_SUMMARY_LIMIT = 500

function normalizeText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function describeMessage(message, limit = INBOX_SUMMARY_LIMIT) {
  const source = message?.source
  const kind = typeof source?.kind === 'string' && source.kind !== '' ? source.kind : 'message'
  const summary = typeof source?.summary === 'string' && source.summary.length > 0
    ? source.summary
    : contentText(message?.content).trim()
  const bounded = summary.length > limit ? summary.slice(0, limit) + '…' : summary
  return bounded.length === 0 ? kind : kind + ': ' + bounded
}

function isUserAuthored(message) {
  const kind = message?.source?.kind
  return kind === 'user' || kind === 'user_answer'
}

function isTerminalJobStatus(status) {
  return TERMINAL_JOB_STATUSES.has(status)
}

function jobResult(job, target, suffix) {
  const status = String(job?.status ?? 'unknown')
  return {
    status: 'job-settled',
    target,
    job_status: status,
    detail: 'Job "' + target + '" settled with status ' + status + suffix,
  }
}

export class WaitService {
  constructor(options = {}) {
    const { ctx, cfg = {}, lifetime, probe, graph } = options
    if (ctx === undefined) throw new Error('WaitService requires ctx')
    this.ctx = ctx
    this.cfg = {
      defaultTimeoutMs: Number.isSafeInteger(cfg.waitDefaultTimeoutMs) && cfg.waitDefaultTimeoutMs > 0
        ? cfg.waitDefaultTimeoutMs
        : 300000,
      minTimeoutMs: Number.isSafeInteger(cfg.waitMinTimeoutMs) && cfg.waitMinTimeoutMs > 0
        ? cfg.waitMinTimeoutMs
        : 1000,
      maxTimeoutMs: Number.isSafeInteger(cfg.waitMaxTimeoutMs) && cfg.waitMaxTimeoutMs > 0
        ? cfg.waitMaxTimeoutMs
        : 3600000,
    }
    this.lifetime = lifetime
    this.probe = typeof probe === 'function' ? probe : () => {}
    this.graph = graph ?? new WaitGraph()
    this.activeWaits = new Set()
    this.recentOutcomes = []
    this.timers = new Set()
    this.reportedInput = new WeakMap()
    this.disposed = false
  }

  /** Diagnostics snapshot used by probes and tests. */
  stats() {
    return {
      edges: this.graph.edgeCount,
      waiters: this.graph.waiterCount,
      activeWaits: this.activeWaits.size,
      activeTimers: this.timers.size,
    }
  }

  /** Notify event-driven UI consumers when wait runtime state changes (no session-event writes). */
  notifyChanged(phase) {
    try {
      if (typeof this.ctx.emit === 'function') this.ctx.emit('async/changed', { service: 'wait', phase })
    } catch {
      // Change notifications are best-effort.
    }
  }

  /** Record one bounded, read-only settled wait outcome for UI consumers (process-local like the wait graph). */
  pushRecentOutcome(entry) {
    this.recentOutcomes.push({ state: 'settled', endedAt: Date.now(), ...entry })
    if (this.recentOutcomes.length > 100) {
      this.recentOutcomes.splice(0, this.recentOutcomes.length - 100)
    }
    this.notifyChanged('settled')
  }

  /** 只读快照：正在等待与最近已结算结果。 */
  snapshot() {
    const active = [...this.activeWaits].map((wait) => ({
      waiterId: String(wait.waiterId ?? ''),
      targetAgentId: wait.targetAgentId === undefined ? null : String(wait.targetAgentId),
      kind: wait.kind ?? 'unknown',
      target: wait.target ?? '',
      reason: wait.reason ?? '',
      timeoutMs: wait.timeoutMs ?? this.cfg.defaultTimeoutMs,
      startedAt: wait.startedAt ?? 0,
      deadlineAt: (wait.startedAt ?? 0) + (wait.timeoutMs ?? this.cfg.defaultTimeoutMs),
    }))
    return { active, recent: this.recentOutcomes.map((entry) => ({ ...entry })) }
  }

  /** Resolve the bounded timeout or reject an out-of-range/invalid value. */
  resolveTimeout(value) {
    if (value === undefined || value === null) return this.cfg.defaultTimeoutMs
    if (!Number.isSafeInteger(value) || value < this.cfg.minTimeoutMs || value > this.cfg.maxTimeoutMs) {
      throw createAsyncError(
        'wait timeout_ms must be an integer from ' + String(this.cfg.minTimeoutMs) +
          ' through ' + String(this.cfg.maxTimeoutMs),
        ASYNC_ERROR_CODES.WAIT_INVALID,
      )
    }
    return value
  }

  requireService(name, message, code = ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE) {
    const service = this.ctx.get(name)
    if (service === undefined || service === null) throw createAsyncError(message, code)
    return service
  }

  requireAgent(options, kind) {
    const agent = options.agent
    if (agent === undefined || agent === null || agent.id === undefined) {
      throw createAsyncError(
        'wait kind "' + kind + '" requires a calling Agent Session',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    return agent
  }

  /**
   * Run one bounded wait with unified timeout, abort, plugin lifetime, and
   * optional caller-steer preemption. Cleanup is idempotent and synchronous.
   */
  runBounded(options, setup) {
    const {
      waiterId, targetAgentId, timeoutMs, signal, target, timeoutDetail,
      steerAgent, steerResult, edgeRelease,
    } = options
    return new Promise((resolve, reject) => {
      let finished = false
      const cleanups = []
      if (typeof edgeRelease === 'function') cleanups.push(edgeRelease)
      let timer
      const activeStartedAt = Date.now()
      const active = {
        waiterId,
        targetAgentId,
        kind: options.kind ?? 'unknown',
        target: typeof options.target === 'string' && options.target !== ''
          ? options.target
          : (targetAgentId === undefined ? '' : String(targetAgentId)),
        reason: typeof options.reason === 'string' ? options.reason : '',
        timeoutMs,
        startedAt: activeStartedAt,
        cancel: (error) => finishErr(error),
      }
      this.activeWaits.add(active)
      this.notifyChanged('start')
      const cleanup = () => {
        for (let index = cleanups.length - 1; index >= 0; index -= 1) {
          try {
            cleanups[index]()
          } catch {
            // Cleanup failures must not overtake the caller's outcome or leave state behind.
          }
        }
        if (timer !== undefined) this.timers.delete(timer)
        this.activeWaits.delete(active)
      }
      const finishOk = (value) => {
        if (finished) return
        finished = true
        cleanup()
        resolve(value)
      }
      const finishErr = (error) => {
        if (finished) return
        finished = true
        cleanup()
        reject(error)
      }
      if (this.lifetime?.aborted === true) {
        finishErr(createAsyncError(
          'wait ended because its plugin was unloaded',
          ASYNC_ERROR_CODES.WAIT_CANCELLED,
        ))
        return
      }
      if (signal?.aborted === true) {
        finishErr(createAsyncError(
          'wait ended because the caller aborted the wait',
          ASYNC_ERROR_CODES.WAIT_ABORTED,
        ))
        return
      }
      timer = setTimeout(() => {
        finishOk({ status: 'timeout', target, detail: timeoutDetail })
      }, timeoutMs)
      this.timers.add(timer)
      cleanups.push(() => {
        clearTimeout(timer)
        this.timers.delete(timer)
      })
      if (signal !== undefined && signal !== null) {
        const onCallerAbort = () => {
          finishErr(createAsyncError(
            'wait ended because the caller aborted the wait',
            ASYNC_ERROR_CODES.WAIT_ABORTED,
          ))
        }
        signal.addEventListener('abort', onCallerAbort, { once: true })
        cleanups.push(() => signal.removeEventListener('abort', onCallerAbort))
      }
      if (this.lifetime !== undefined && this.lifetime !== null) {
        const onLifetimeAbort = () => {
          finishErr(createAsyncError(
            'wait ended because its plugin was unloaded',
            ASYNC_ERROR_CODES.WAIT_CANCELLED,
          ))
        }
        this.lifetime.addEventListener('abort', onLifetimeAbort, { once: true })
        cleanups.push(() => this.lifetime.removeEventListener('abort', onLifetimeAbort))
      }
      const control = {
        finishOk,
        finishErr,
        addCleanup: (fn) => cleanups.push(fn),
        isFinished: () => finished,
      }
      try {
        setup(control)
      } catch (error) {
        finishErr(error)
      }
      if (!finished && steerAgent !== undefined && typeof steerResult === 'function') {
        const checkSteer = () => {
          if (finished) return
          const pending = steerAgent?.inbox?.nextStep
          if (Array.isArray(pending) && pending.some(isUserAuthored)) {
            try {
              finishOk(steerResult())
            } catch (error) {
              finishErr(error)
            }
          }
        }
        const off = this.ctx.on('agent/inbox/inserted', (payload) => {
          if (payload?.agent === steerAgent
            || String(payload?.agent?.id ?? '') === String(steerAgent?.id ?? '')) {
            checkSteer()
          }
        })
        if (typeof off === 'function') control.addCleanup(off)
        checkSteer()
      }
    })
  }

  interruptedResult(target, kindLabel, jobStatus, suffix) {
    return {
      status: 'interrupted',
      target,
      reason: 'user-steered',
      ...(jobStatus === undefined ? {} : { job_status: jobStatus }),
      detail: 'Wait for ' + kindLabel + ' "' + target + '" ended early because the user steered the calling Session' +
        (jobStatus === undefined ? '' : ' (current status: ' + jobStatus + ')') + suffix,
    }
  }

  /** Public entry used by wait and other plugins. */
  async wait(options = {}) {
    const startedAt = Date.now()
    const kind = options?.kind
    const targetLabel = normalizeText(options?.target)
    try {
      if (typeof kind !== 'string' || !WAIT_KINDS.includes(kind)) {
        throw createAsyncError(
          'wait does not support kind ' + JSON.stringify(String(kind)) +
            '; supported kinds: ' + WAIT_KINDS.join(', '),
          ASYNC_ERROR_CODES.WAIT_INVALID,
        )
      }
      const timeoutMs = this.resolveTimeout(options?.timeoutMs)
      const reason = normalizeText(options?.reason)
      this.probe({
        event: 'wait-start',
        kind,
        target: targetLabel ?? null,
        timeoutMs,
        waiterSessionId: options?.agent?.id === undefined ? null : String(options.agent.id),
      })
      const result = await this.dispatch({ ...options, kind, target: targetLabel, timeoutMs, reason })
      this.pushRecentOutcome({
        sourceSessionId: options?.agent?.id === undefined ? null : String(options.agent.id),
        kind,
        target: targetLabel ?? (typeof result?.target === 'string' ? result.target : ''),
        reason: reason ?? '',
        timeoutMs,
        startedAt,
        status: typeof result?.status === 'string' ? result.status : 'settled',
        outcome: typeof result?.status === 'string' ? result.status : 'settled',
        detail: typeof result?.detail === 'string' ? result.detail.slice(0, 500) : '',
        errorCode: null,
        errorName: null,
        jobStatus: typeof result?.job_status === 'string' ? result.job_status : null,
        messageSource: typeof result?.message_source === 'string' ? result.message_source : null,
        messageSummary: typeof result?.message_summary === 'string' ? result.message_summary.slice(0, 400) : null,
        approvalOutcome: typeof result?.approval_outcome === 'string' ? result.approval_outcome : null,
        questionOutcome: typeof result?.question_outcome === 'string' ? result.question_outcome : null,
        monitorEvent: typeof result?.monitor_event === 'string' ? result.monitor_event : null,
        monitorText: typeof result?.monitor_text === 'string' ? result.monitor_text.slice(0, 400) : null,
      })
      this.probe({
        event: 'wait-end',
        kind,
        target: targetLabel ?? result?.target ?? null,
        status: result?.status ?? null,
        elapsedMs: Date.now() - startedAt,
        ...this.stats(),
      })
      return result
    } catch (error) {
      this.pushRecentOutcome({
        sourceSessionId: options?.agent?.id === undefined ? null : String(options.agent.id),
        kind: typeof kind === 'string' ? kind : 'unknown',
        target: targetLabel ?? '',
        reason: normalizeText(options?.reason) ?? '',
        timeoutMs: Number.isSafeInteger(options?.timeoutMs) ? options.timeoutMs : this.cfg.defaultTimeoutMs,
        startedAt,
        status: 'error',
        outcome: 'error',
        detail: errorMessage(error).slice(0, 500),
        errorCode: typeof error?.code === 'string' ? error.code : null,
        errorName: typeof error?.name === 'string' ? error.name : null,
      })
      this.probe({
        event: 'wait-error',
        kind: kind ?? null,
        target: targetLabel ?? null,
        code: typeof error?.code === 'string' ? error.code : null,
        message: errorMessage(error).slice(0, 240),
        elapsedMs: Date.now() - startedAt,
        ...this.stats(),
      })
      throw error
    }
  }

  async dispatch(options) {
    switch (options.kind) {
      case 'agent-idle': return await this.waitAgentIdle(options)
      case 'inbox': return await this.waitInbox(options)
      case 'job': return await this.waitJob(options)
      case 'approval': return await this.waitApproval(options)
      case 'question': return await this.waitQuestion(options)
      case 'monitor': return await this.waitMonitor(options)
      default:
        throw createAsyncError('wait does not support kind ' + JSON.stringify(String(options.kind)), ASYNC_ERROR_CODES.WAIT_INVALID)
    }
  }

  async waitAgentIdle(options) {
    const agent = this.requireAgent(options, 'agent-idle')
    const agents = this.requireService(
      'agents',
      'wait kind "agent-idle" requires the dsh agents service; no live Agent registry is composed here',
    )
    const rawTarget = normalizeText(options.target)
    if (rawTarget === undefined) {
      throw createAsyncError('wait kind "agent-idle" requires a non-empty target Agent id or name', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const waiterId = String(agent.id)
    if (rawTarget === waiterId) {
      throw createAsyncError(
        'wait refused (WAIT_SELF): an Agent cannot wait for its own idle state',
        ASYNC_ERROR_CODES.WAIT_SELF,
      )
    }
    let targetAgent = typeof agents.get === 'function' ? agents.get(rawTarget) : undefined
    let targetId = rawTarget
    if (targetAgent === undefined) {
      const subagents = this.ctx.get('subagents')
      if (subagents !== undefined && typeof subagents.resolveName === 'function') {
        try {
          const resolved = await subagents.resolveName(agent, rawTarget, options.signal)
          if (resolved !== undefined && resolved !== null) {
            targetId = String(resolved)
            targetAgent = typeof agents.get === 'function' ? agents.get(resolved) : undefined
          }
        } catch (error) {
          throw createAsyncError(
            'wait kind "agent-idle": could not resolve target "' + rawTarget + '": ' + errorMessage(error),
            ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
          )
        }
      }
    }
    if (targetAgent === undefined) {
      throw createAsyncError(
        'wait kind "agent-idle": no live Agent "' + rawTarget + '" is visible',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      )
    }
    targetId = String(targetAgent.id ?? targetId)
    if (targetId === waiterId) {
      throw createAsyncError(
        'wait refused (WAIT_SELF): an Agent cannot wait for its own idle state',
        ASYNC_ERROR_CODES.WAIT_SELF,
      )
    }
    this.graph.assertNotSelfWait(waiterId, targetId, options.kind)
    this.graph.assertAcyclic(waiterId, targetId)
    const { release } = this.graph.register(waiterId, {
      kind: options.kind,
      target: targetId,
      targetAgentId: targetId,
    })
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    const label = rawTarget === targetId ? targetId : rawTarget
    const timeoutDetail = 'Wait for Agent "' + label + '" to become idle timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    return await this.runBounded({
      waiterId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: targetId,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: label,
      timeoutDetail,
      steerAgent: agent,
      steerResult: () => this.interruptedResult(label, 'Agent idle', undefined, suffix),
      edgeRelease: release,
    }, (control) => {
      const offStatus = this.ctx.on('agent/status', (payload) => {
        if (payload?.agent === targetAgent || String(payload?.agent?.id ?? '') === targetId) {
          if (payload?.status === 'idle') {
            control.finishOk({
              status: 'agent-idle',
              target: label,
              detail: 'Agent "' + label + '" is idle' + suffix,
            })
          }
        }
      })
      if (typeof offStatus === 'function') control.addCleanup(offStatus)
      const offDisposed = this.ctx.on('agent/disposed', (payload) => {
        if (payload?.agent === targetAgent || String(payload?.agent?.id ?? '') === targetId) {
          control.finishOk({
            status: 'agent-idle',
            target: label,
            disposed: true,
            detail: 'Agent "' + label + '" was disposed before it became idle' + suffix,
          })
        }
      })
      if (typeof offDisposed === 'function') control.addCleanup(offDisposed)
      // Subscribe before reading status so a transition cannot fall between check and wait.
      const current = typeof agents.get === 'function' ? agents.get(targetId) : targetAgent
      if (current === undefined) {
        control.finishOk({
          status: 'agent-idle',
          target: label,
          disposed: true,
          detail: 'Agent "' + label + '" is no longer live' + suffix,
        })
        return
      }
      if (current.status === 'idle') {
        control.finishOk({
          status: 'agent-idle',
          target: label,
          detail: 'Agent "' + label + '" is already idle' + suffix,
        })
      }
    })
  }

  async waitInbox(options) {
    const agent = this.requireAgent(options, 'inbox')
    const agents = this.requireService(
      'agents',
      'wait kind "inbox" requires the dsh agents service; no live Agent registry is composed here',
    )
    if (typeof agents.get === 'function' && agents.get(agent.id) !== agent) {
      throw createAsyncError(
        'wait kind "inbox" requires the exact live calling Agent',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      )
    }
    const filterText = normalizeText(options.target)
    const sourceOption = normalizeText(options.source)
    const filterSource = sourceOption === undefined || sourceOption === 'any' ? undefined : sourceOption
    if (options.source !== undefined && options.source !== null && typeof options.source !== 'string') {
      throw createAsyncError('wait source must be a string', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const waiterId = String(agent.id)
    const rootCallId = options.rootCallId === undefined || options.rootCallId === null
      ? undefined
      : String(options.rootCallId)
    const previous = this.reportedInput.get(agent)
    const seen = previous !== undefined && rootCallId !== undefined && previous.rootCallId === rootCallId
      ? previous.ids
      : undefined
    const matches = (message) => {
      if (message === undefined || message === null) return false
      if (filterSource !== undefined && message.source?.kind !== filterSource) return false
      if (filterText !== undefined && !contentText(message.content).includes(filterText)) return false
      if (seen !== undefined && seen.has(message.id)) return false
      return true
    }
    const { release } = this.graph.register(waiterId, {
      kind: options.kind,
      target: filterText ?? filterSource ?? 'inbox',
    })
    const label = filterText !== undefined
      ? 'inbox matching "' + filterText + '"'
      : filterSource !== undefined ? 'inbox from source "' + filterSource + '"' : 'inbox'
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    const timeoutDetail = 'Wait for ' + label + ' timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    return await this.runBounded({
      waiterId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: label,
      timeoutDetail,
      edgeRelease: release,
    }, (control) => {
      const report = (message) => {
        const pending = [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]
        const ids = new Set(pending.map((item) => item.id))
        if (message.id !== undefined) ids.add(message.id)
        if (rootCallId !== undefined) {
          this.reportedInput.set(agent, { rootCallId, ids })
        }
        control.finishOk({
          status: 'inbox',
          target: label,
          message_source: message.source?.kind ?? 'message',
          message_summary: describeMessage(message),
          ...(typeof message.id === 'string' ? { message_id: message.id } : {}),
          detail: 'New input is pending on the calling Agent inbox (not consumed): ' + describeMessage(message) + suffix,
        })
      }
      const off = this.ctx.on('agent/inbox/inserted', (payload) => {
        if (payload?.agent === agent || String(payload?.agent?.id ?? '') === waiterId) {
          if (matches(payload?.message)) report(payload.message)
        }
      })
      if (typeof off === 'function') control.addCleanup(off)
      // Scan pending lists only after subscribing: arrival cannot be missed, and nothing is removed.
      const pending = [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]
      const found = pending.find(matches)
      if (found !== undefined) report(found)
    })
  }

  async waitJob(options) {
    const agent = this.requireAgent(options, 'job')
    const jobs = this.requireService(
      'jobs',
      'wait kind "job" requires the dsh jobs service; no background-job registry is composed here',
    )
    const jobId = normalizeText(options.target)
    if (jobId === undefined) {
      throw createAsyncError('wait kind "job" requires a non-empty job_id target', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const ownerId = String(agent.id)
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    let current
    try {
      current = jobs.get(jobId, agent.id)
    } catch (error) {
      throw createAsyncError(
        'wait kind "job" cannot see job "' + jobId + '": ' + errorMessage(error),
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      )
    }
    if (current === undefined) {
      throw createAsyncError(
        'wait kind "job": no job "' + jobId + '" is visible to this Agent; pass the exact jobId returned by bash/run_code (use job_list if unsure) and do not use a closed monitor id',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      )
    }
    if (isTerminalJobStatus(current.status)) {
      return jobResult(current, jobId, suffix)
    }
    const jobOwner = current.owner === undefined || current.owner === null ? undefined : String(current.owner)
    if (jobOwner !== undefined && jobOwner !== ownerId) {
      this.graph.assertNotSelfWait(ownerId, jobOwner, options.kind)
      this.graph.assertAcyclic(ownerId, jobOwner)
    }
    const { release } = this.graph.register(ownerId, {
      kind: options.kind,
      target: jobId,
      ...(jobOwner !== undefined && jobOwner !== ownerId ? { targetAgentId: jobOwner } : {}),
    })
    const timeoutDetail = 'Wait for job "' + jobId + '" timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    const currentJobStatus = () => {
      try {
        const latest = jobs.get(jobId, agent.id)
        return latest?.status
      } catch {
        return undefined
      }
    }
    return await this.runBounded({
      waiterId: ownerId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: jobOwner !== undefined && jobOwner !== ownerId ? jobOwner : undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: jobId,
      timeoutDetail,
      steerAgent: agent,
      steerResult: () => this.interruptedResult(jobId, 'job', currentJobStatus(), suffix),
      edgeRelease: release,
    }, (control) => {
      const filter = agent.id === undefined ? { owners: 'all' } : { owner: agent.id }
      const off = typeof jobs.events?.subscribe === 'function'
        ? jobs.events.subscribe(filter, (event) => {
            if (event?.job?.id !== jobId) return
            if (event.type === 'settled') {
              control.finishOk(jobResult(event.job, jobId, suffix))
            } else if (event.type === 'removed') {
              control.finishOk({
                status: 'job-settled',
                target: jobId,
                job_status: String(event.job?.status ?? 'removed'),
                detail: 'Job "' + jobId + '" is no longer visible' + suffix,
              })
            }
          })
        : () => {}
      if (typeof off === 'function') control.addCleanup(off)
      // Subscribe first, then re-check current state so a settlement in between cannot be lost.
      if (control.isFinished()) return
      try {
        const latest = jobs.get(jobId, agent.id)
        if (latest === undefined) {
          control.finishOk({
            status: 'job-settled',
            target: jobId,
            job_status: 'removed',
            detail: 'Job "' + jobId + '" is no longer visible' + suffix,
          })
        } else if (isTerminalJobStatus(latest.status)) {
          control.finishOk(jobResult(latest, jobId, suffix))
        }
      } catch (error) {
        control.finishOk({
          status: 'job-settled',
          target: jobId,
          job_status: 'removed',
          detail: 'Job "' + jobId + '" is no longer visible: ' + errorMessage(error) + suffix,
        })
      }
    })
  }

  async scanApprovalDecided(session) {
    const decided = new Map()
    try {
      const events = await readSessionEvents(session)
      for (const event of events) {
        if (event?.type !== 'approval/decided') continue
        const id = event.data?.id
        if (id !== undefined && id !== null) decided.set(String(id), String(event.data?.outcome ?? 'unavailable'))
      }
    } catch {
      // A read failure leaves the map empty; live subscription still works.
    }
    return decided
  }

  async waitApproval(options) {
    const agent = this.requireAgent(options, 'approval')
    this.requireService(
      'approval',
      'wait kind "approval" requires the dsh approval service (ctx.approval); no approval channel is composed here',
    )
    const session = agent.session
    if (!canReadSessionEvents(session)) {
      throw createAsyncError(
        'wait kind "approval" requires a session-backed calling Agent',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    if (options.target !== undefined && options.target !== null && typeof options.target !== 'string') {
      throw createAsyncError('wait target must be a string', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const targetId = normalizeText(options.target)
    const waiterId = String(agent.id)
    const sessionId = String(session.id)
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    const makeResult = (id, outcome) => ({
      status: 'approval',
      target: id,
      approval_outcome: outcome,
      detail: 'Approval "' + id + '" decided with outcome "' + outcome + '"' + suffix,
    })
    const decided = await this.scanApprovalDecided(session)
    if (targetId !== undefined && decided.has(targetId)) {
      return makeResult(targetId, decided.get(targetId))
    }
    const { release } = this.graph.register(waiterId, {
      kind: options.kind,
      target: targetId ?? 'approval',
    })
    const label = targetId ?? 'next approval'
    const timeoutDetail = 'Wait for ' + label + ' timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    return await this.runBounded({
      waiterId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: label,
      timeoutDetail,
      steerAgent: agent,
      steerResult: () => this.interruptedResult(label, 'approval', undefined, suffix),
      edgeRelease: release,
    }, (control) => {
      const off = this.ctx.on('session/event', (subject, event) => {
        if (String(subject?.id ?? '') !== sessionId) return
        if (event?.type !== 'approval/decided') return
        const id = String(event.data?.id ?? '')
        if (targetId !== undefined && id !== targetId) return
        control.finishOk(makeResult(id === '' ? (targetId ?? 'approval') : id, String(event.data?.outcome ?? 'unavailable')))
      })
      if (typeof off === 'function') control.addCleanup(off)
      if (control.isFinished()) return
      if (targetId !== undefined) {
        // Subscribe first, then re-read asynchronously so an event between the two cannot be missed.
        void this.scanApprovalDecided(session).then((late) => {
          if (late.has(targetId)) control.finishOk(makeResult(targetId, late.get(targetId)))
        }, () => {})
      }
    })
  }

  async scanQuestions(session) {
    const askCallIds = new Set()
    const settled = new Set()
    try {
      const events = await readSessionEvents(session)
      for (const event of events) {
        if (event?.type === 'tool/call' && event.data?.name === 'ask_user_question') {
          const callId = event.data?.callId
          if (callId !== undefined && callId !== null) askCallIds.add(String(callId))
        }
      }
      for (const event of events) {
        if (event?.type === 'tool/result') {
          const callId = event.data?.message?.toolCallId ?? event.data?.callId
          if (callId !== undefined && callId !== null) settled.add(String(callId))
        } else if (event?.type === 'user/message' && event.data?.source?.kind === 'user-question-reply') {
          const callId = event.data?.source?.callId
          if (callId !== undefined && callId !== null) settled.add(String(callId))
        }
      }
    } catch {
      // Live subscription still works when history cannot be read.
    }
    return { askCallIds, settled }
  }

  async waitQuestion(options) {
    const agent = this.requireAgent(options, 'question')
    this.requireService(
      'userQuestions',
      'wait kind "question" requires the dsh userQuestions service (ctx.userQuestions); no question channel is composed here',
    )
    const session = agent.session
    if (!canReadSessionEvents(session)) {
      throw createAsyncError(
        'wait kind "question" requires a session-backed calling Agent',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    if (options.target !== undefined && options.target !== null && typeof options.target !== 'string') {
      throw createAsyncError('wait target must be a string', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const targetId = normalizeText(options.target)
    const waiterId = String(agent.id)
    const sessionId = String(session.id)
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    const makeResult = (callId) => ({
      status: 'question',
      target: callId,
      question_outcome: 'settled',
      detail: 'User question call "' + callId + '" is settled' + suffix,
    })
    const initial = await this.scanQuestions(session)
    if (targetId !== undefined && initial.settled.has(targetId)) return makeResult(targetId)
    const askCallIds = initial.askCallIds
    const { release } = this.graph.register(waiterId, {
      kind: options.kind,
      target: targetId ?? 'question',
    })
    const label = targetId ?? 'next user question'
    const timeoutDetail = 'Wait for ' + label + ' timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    return await this.runBounded({
      waiterId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: label,
      timeoutDetail,
      steerAgent: agent,
      steerResult: () => this.interruptedResult(label, 'question', undefined, suffix),
      edgeRelease: release,
    }, (control) => {
      const off = this.ctx.on('session/event', (subject, event) => {
        if (String(subject?.id ?? '') !== sessionId) return
        if (event?.type === 'tool/call' && event.data?.name === 'ask_user_question') {
          const callId = event.data?.callId
          if (callId !== undefined && callId !== null) askCallIds.add(String(callId))
          return
        }
        if (event?.type === 'tool/result') {
          const callId = String(event.data?.message?.toolCallId ?? event.data?.callId ?? '')
          if (callId === '') return
          if (targetId !== undefined) {
            if (callId === targetId) control.finishOk(makeResult(callId))
            return
          }
          if (askCallIds.has(callId)) control.finishOk(makeResult(callId))
          return
        }
        if (event?.type === 'user/message' && event.data?.source?.kind === 'user-question-reply') {
          const callId = String(event.data?.source?.callId ?? '')
          if (targetId !== undefined) {
            if (callId === targetId) control.finishOk(makeResult(callId))
            return
          }
          control.finishOk(makeResult(callId === '' ? 'question' : callId))
        }
      })
      if (typeof off === 'function') control.addCleanup(off)
      if (control.isFinished()) return
      if (targetId !== undefined) {
        void this.scanQuestions(session).then((late) => {
          if (late.settled.has(targetId)) control.finishOk(makeResult(targetId))
        }, () => {})
      }
    })
  }

  async waitMonitor(options) {
    const agent = this.requireAgent(options, 'monitor')
    const monitors = this.requireService(
      'monitorRuntime',
      'wait kind "monitor" requires the monitorRuntime service; no monitor provider is composed here',
    )
    if (typeof monitors.wait !== 'function') {
      throw createAsyncError(
        'wait kind "monitor" requires monitorRuntime.wait(monitorId, options)',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    const monitorId = normalizeText(options.target)
    if (monitorId === undefined) {
      throw createAsyncError('wait kind "monitor" requires a non-empty monitor_id target', ASYNC_ERROR_CODES.WAIT_INVALID)
    }
    const waiterId = String(agent.id)
    const suffix = options.reason === undefined ? '' : ' (reason: ' + options.reason + ')'
    const current = typeof monitors.get === 'function' ? monitors.get(monitorId, waiterId) : undefined
    if (typeof monitors.get === 'function' && current === undefined) {
      throw createAsyncError(
        'wait kind "monitor": no monitor "' + monitorId + '" is visible to this Agent; monitor ids are one-shot and terminal records expire (read the delivered closing message and wait on any promoted jobId with kind "job")',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      )
    }
    if (current !== undefined && current.status !== 'running') {
      return {
        status: 'monitor',
        target: monitorId,
        monitor_event: String(current.status),
        detail: 'Monitor "' + monitorId + '" already ended with status ' + String(current.status) + suffix,
      }
    }
    const ownerId = current?.ownerSessionId === undefined || current?.ownerSessionId === null
      ? undefined
      : String(current.ownerSessionId)
    if (ownerId !== undefined && ownerId !== waiterId) {
      this.graph.assertNotSelfWait(waiterId, ownerId, options.kind)
      this.graph.assertAcyclic(waiterId, ownerId)
    }
    const { release } = this.graph.register(waiterId, {
      kind: options.kind,
      target: monitorId,
      ...(ownerId !== undefined && ownerId !== waiterId ? { targetAgentId: ownerId } : {}),
    })
    const timeoutDetail = 'Wait for monitor "' + monitorId + '" timed out after ' + String(options.timeoutMs) + ' ms' + suffix
    return await this.runBounded({
      waiterId,
      kind: options.kind,
      reason: options.reason,
      targetAgentId: ownerId !== undefined && ownerId !== waiterId ? ownerId : undefined,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      target: monitorId,
      timeoutDetail,
      steerAgent: agent,
      steerResult: () => this.interruptedResult(monitorId, 'monitor', undefined, suffix),
      edgeRelease: release,
    }, (control) => {
      const inner = new AbortController()
      control.addCleanup(() => inner.abort())
      let pending
      try {
        pending = Promise.resolve(monitors.wait(monitorId, { agentId: waiterId, signal: inner.signal }))
      } catch (error) {
        control.finishErr(error)
        return
      }
      pending.then((event) => {
        const eventKind = String(event?.eventKind ?? event?.status ?? 'event')
        const text = typeof event?.text === 'string' ? event.text : undefined
        control.finishOk({
          status: 'monitor',
          target: monitorId,
          monitor_event: eventKind,
          ...(text === undefined ? {} : { monitor_text: text }),
          detail: 'Monitor "' + monitorId + '" event "' + eventKind + '"' +
            (text !== undefined && text.length > 0 ? ': ' + text.slice(0, 400) : '') + suffix,
        })
      }, (error) => {
        if (inner.signal.aborted) return
        control.finishErr(error)
      })
    })
  }

  /** Cancel active waits whose waiter or cross-agent target matches a disposed id. */
  cancelWaitersFor(id, reason) {
    const key = String(id)
    const error = createAsyncError(
      'wait ended because the ' + reason + ' Session/Agent was disposed',
      ASYNC_ERROR_CODES.WAIT_CANCELLED,
    )
    for (const active of [...this.activeWaits]) {
      if (active.waiterId === key || (active.targetAgentId !== undefined && active.targetAgentId === key)) {
        active.cancel(error)
      }
    }
  }

  /** Clear remaining edges/timers after the lifetime abort; idempotent. */
  dispose() {
    if (this.disposed) return this.stats()
    this.disposed = true
    this.graph.clear()
    for (const timer of [...this.timers]) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const active of [...this.activeWaits]) {
      try {
        active.cancel(createAsyncError(
          'wait ended because its plugin was unloaded',
          ASYNC_ERROR_CODES.WAIT_CANCELLED,
        ))
      } catch {
        // Defensive: active cleanup already gone.
      }
    }
    this.activeWaits.clear()
    this.recentOutcomes = []
    this.reportedInput = new WeakMap()
    this.notifyChanged('dispose')
    return this.stats()
  }
}
