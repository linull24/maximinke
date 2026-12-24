/**
 * Self-built monitor service (monitorRuntime), backed by ctx.jobs as runner.
 *
 * dsh has no monitors service; this plugin owns command and WebSocket watchers
 * as ctx.jobs jobs (kind monitor). Each output line becomes a SessionEvent
 * (`plugin:async/monitor-event`) first, then an wakeRuntime delivery; deadline
 * expiration sends exactly one notice and stops the watcher; cancel, Agent or
 * Session disposal, and plugin unload stop processes/sockets and clear timers,
 * waiters, and job records. Large lines are spilled through ctx.spillStore when
 * available, otherwise bounded with an explicit truncation notice.
 */

import { spawn } from 'node:child_process'
import { ASYNC_ERROR_CODES, createAsyncError, errorMessage } from './errors.js'
import { MONITOR_EVENT_RECORD } from './projection.js'

export const MONITOR_KIND = 'monitor'
export const TERMINAL_MONITOR_HISTORY_LIMIT = 64

function normalizeText(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function truncateHeadUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let result = Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8')
  while (result.endsWith('\uFFFD')) result = result.slice(0, -1)
  return result
}

function normalizeTaskOutcome(result) {
  if (result === null || typeof result !== 'object') return { status: 'completed' }
  const status = result.status === 'completed' || result.status === 'killed' || result.status === 'failed'
    ? result.status
    : 'completed'
  const outcome = { status }
  if (typeof result.detail === 'string') outcome.detail = result.detail
  if (typeof result.text === 'string') outcome.text = result.text
  if (typeof result.result === 'string') outcome.result = result.result
  return outcome
}

function viewOfRecord(rec) {
  return {
    monitorId: rec.id,
    jobId: rec.id,
    ownerSessionId: rec.ownerSessionId,
    sourceType: rec.sourceType,
    label: rec.label,
    status: rec.status,
    ttlMs: rec.ttlMs,
    startedAt: rec.startedAt,
    expiresAt: rec.expiresAt,
    lineCount: rec.nextLineIndex - 1,
  }
}

export class Monitors {
  constructor(options = {}) {
    const { ctx, cfg = {}, lifetime, probe, wake, appendRecord, readProjection, webSocketFactory, childProcessFactory } = options
    if (ctx === undefined) throw new Error('Monitors requires ctx')
    const defaultTtl = Number.isSafeInteger(cfg.monitorDefaultTtlMs) && cfg.monitorDefaultTtlMs > 0
      ? cfg.monitorDefaultTtlMs
      : 1800000
    const maxTtl = Number.isSafeInteger(cfg.monitorMaxTtlMs) && cfg.monitorMaxTtlMs > 0
      ? cfg.monitorMaxTtlMs
      : 1800000
    this.ctx = ctx
    this.cfg = {
      defaultTtlMs: Math.min(defaultTtl, maxTtl),
      maxTtlMs: maxTtl,
      eventMaxBytes: Number.isSafeInteger(cfg.monitorEventMaxBytes) && cfg.monitorEventMaxBytes > 0
        ? cfg.monitorEventMaxBytes
        : 2048,
    }
    this.lifetime = lifetime
    this.probe = typeof probe === 'function' ? probe : () => {}
    this.wake = wake
    this.appendRecord = typeof appendRecord === 'function' ? appendRecord : null
    this.readProjection = typeof readProjection === 'function' ? readProjection : undefined
    this.webSocketFactory = typeof webSocketFactory === 'function' ? webSocketFactory : undefined
    this.childProcessFactory = typeof childProcessFactory === 'function' ? childProcessFactory : undefined
    /** @type {Map<string, object>} */
    this.records = new Map()
    /** @type {Map<string, object>} Small bounded history so late wait on a one-shot monitor returns its terminal event instead of an error. */
    this.terminalRecords = new Map()
    /** @type {Set<object>} */
    this.childProcesses = new Set()
    /** @type {Set<object>} */
    this.webSockets = new Set()
    /** @type {Map<string, object>} */
    this.timers = new Map()
    /** @type {Map<string, Set<object>>} */
    this.waiters = new Map()
    this.controllerDisposer = undefined
    this.disposed = false
    this.disposePromise = undefined
  }

  notifyChanged(phase, monitorId) {
    try {
      if (typeof this.ctx.emit === 'function') {
        this.ctx.emit('async/changed', { service: 'monitors', phase, monitorId: monitorId === undefined ? null : String(monitorId) })
      }
    } catch {
      // Change notifications are best-effort.
    }
  }

  countWaiters() {
    let total = 0
    for (const set of this.waiters.values()) total += set.size
    return total
  }

  /** Diagnostics snapshot used by probes and tests. */
  stats() {
    return {
      monitors: this.records.size,
      childProcesses: this.childProcesses.size,
      webSockets: this.webSockets.size,
      timers: this.timers.size,
      waiters: this.countWaiters(),
    }
  }

  /** Resolve the monitor TTL or reject an invalid/over-limit value. */
  resolveTtl(value) {
    if (value === undefined || value === null) return this.cfg.defaultTtlMs
    if (!Number.isSafeInteger(value) || value <= 0 || value > this.cfg.maxTtlMs) {
      throw createAsyncError(
        'monitor ttl_ms must be an integer from 1 through ' + String(this.cfg.maxTtlMs) +
          ' (default ' + String(this.cfg.defaultTtlMs) + ')',
        ASYNC_ERROR_CODES.MONITOR_INVALID,
      )
    }
    return value
  }

  validateSource(source) {
    if (typeof source !== 'object' || source === null) {
      throw createAsyncError('monitor requires a source descriptor', ASYNC_ERROR_CODES.MONITOR_INVALID)
    }
    if (source.type === 'command') {
      const command = normalizeText(source.command)
      if (command === undefined) {
        throw createAsyncError('monitor command source requires a non-empty command', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      return { type: 'command', command }
    }
    if (source.type === 'job') {
      const jobId = normalizeText(source.jobId)
      if (jobId === undefined) {
        throw createAsyncError('monitor job source requires a non-empty job_id from a real dsh background job', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      return { type: 'job', jobId }
    }
    if (source.type === 'websocket') {
      const url = normalizeText(source.url)
      if (url === undefined) {
        throw createAsyncError('monitor websocket source requires a non-empty url', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      let parsed
      try {
        parsed = new URL(url)
      } catch {
        throw createAsyncError('monitor websocket url is not valid: ' + url, ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
        throw createAsyncError('monitor websocket url must use ws:// or wss://', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      const factory = this.webSocketFactory ?? globalThis.WebSocket
      if (typeof factory !== 'function') {
        throw createAsyncError(
          'monitor websocket source requires runtime WebSocket support (global WebSocket unavailable)',
          ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
        )
      }
      return { type: 'websocket', url }
    }
    throw createAsyncError('monitor source type must be "job", "command", or "websocket"', ASYNC_ERROR_CODES.MONITOR_INVALID)
  }

  requireLiveAgent(agent) {
    if (agent === undefined || agent === null || agent.id === undefined) {
      throw createAsyncError('monitor requires a calling Agent Session', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.get !== 'function') {
      throw createAsyncError(
        'monitor requires the dsh agents service (ctx.agents); no live Agent registry is composed here',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    if (agents.get(agent.id) !== agent) {
      throw createAsyncError('monitor requires the exact live calling Agent', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
    }
    return agents
  }

  attachController(jobs) {
    if (this.controllerDisposer !== undefined) return
    if (typeof jobs.attachController !== 'function') return
    const disposer = jobs.attachController('monitors')
    if (typeof disposer === 'function') this.controllerDisposer = disposer
  }

  /**
   * Start one monitor backed by a ctx.jobs job.
   * @param {object} options - { agent, source, label?, ttlMs?, toolCallId?, rootCallId?, cwd? }
   */
  async start(options = {}) {
    if (this.disposed) {
      throw createAsyncError('monitorRuntime is disposed because its plugin was unloaded', ASYNC_ERROR_CODES.MONITOR_UNAVAILABLE)
    }
    const agent = options.agent
    this.requireLiveAgent(agent)
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined || jobs === null || typeof jobs.start !== 'function') {
      throw createAsyncError(
        'monitor requires the dsh jobs service (ctx.jobs) as its runner; no background-job registry is composed here',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    const source = this.validateSource(options.source)
    const ttlMs = this.resolveTtl(options.ttlMs)
    const defaultLabel = source.type === 'command' ? source.command : (source.type === 'websocket' ? source.url : 'job ' + source.jobId)
    const label = normalizeText(options.label) ?? defaultLabel.slice(0, 120)
    const cwd = normalizeText(options.cwd)
      ?? (typeof agent.session?.header?.cwd === 'string' ? agent.session.header.cwd : process.cwd())
    const startedAt = Date.now()
    let resolveFinalize
    const rec = {
      id: undefined,
      jobId: undefined,
      ownerSessionId: String(agent.id),
      sourceType: source.type,
      label,
      ttlMs,
      startedAt,
      expiresAt: startedAt + ttlMs,
      status: 'running',
      nextLineIndex: 1,
      lineChain: Promise.resolve(),
      deadlineTimer: undefined,
      deadlineFired: false,
      cancelRequested: false,
      cancelReason: undefined,
      watcherEnded: false,
      finished: false,
      finalized: false,
      finalizeWork: Promise.resolve(),
      finalizePromise: new Promise((resolve) => { resolveFinalize = resolve }),
      resolveFinalize,
      child: undefined,
      killTimer: undefined,
      ws: undefined,
      lastTerminalEvent: undefined,
      startCallId: normalizeText(options.toolCallId),
      cancelWatcher: undefined,
      job: undefined,
      internalWaitController: new AbortController(),
      internalWait: undefined,
    }
    rec.finalizePromise = new Promise((resolve) => { resolveFinalize = resolve })
    rec.resolveFinalize = resolveFinalize
    this.attachController(jobs)
    const description = normalizeText(options.description)
    const jobSpec = {
      kind: MONITOR_KIND,
      label,
      ...(description === undefined ? {} : { description }),
      owner: agent.id,
      ...(rec.startCallId === undefined ? {} : {
        toolCall: { callId: rec.startCallId, rootCallId: normalizeText(options.rootCallId) ?? rec.startCallId },
      }),
      run: (job) => {
        rec.job = job
        rec.jobId = String(job.id)
        rec.id = String(job.id)
        return this.createWatcher(rec, job, source, cwd)
      },
    }
    let jobId
    try {
      jobId = String(jobs.start(jobSpec))
    } catch (error) {
      throw createAsyncError('monitor failed to start its runner job: ' + errorMessage(error), ASYNC_ERROR_CODES.MONITOR_UNAVAILABLE)
    }
    rec.jobId = jobId
    rec.id = jobId
    this.records.set(jobId, rec)
    this.notifyChanged('start', jobId)
    const deadlineTimer = setTimeout(() => {
      void this.handleDeadline(rec).catch((error) => {
        this.probe({ event: 'monitor-deadline-error', monitorId: rec.id, reason: errorMessage(error) })
      })
    }, ttlMs)
    this.timers.set(jobId, deadlineTimer)
    rec.deadlineTimer = deadlineTimer
    if (typeof jobs.wait === 'function') {
      rec.internalWait = Promise.resolve(jobs.wait(jobId, ttlMs + 60000, agent.id, rec.internalWaitController.signal))
        .catch(() => {})
    }
    this.probe({
      event: 'monitor-start',
      monitorId: jobId,
      jobId,
      ownerSessionId: rec.ownerSessionId,
      sourceType: source.type,
      label,
      ttlMs,
    })
    return {
      monitor_id: jobId,
      job_id: jobId,
      source: rec.sourceType,
      status: 'running',
      ttl_ms: ttlMs,
      expires_at: rec.expiresAt,
      detail: 'Watching ' + (source.type === 'job' ? 'job ' + source.jobId : source.type) + ' as monitor ' + jobId + ' (ttl ' + String(ttlMs) + ' ms)',
    }
  }

  /**
   * Start one monitor backed by a ctx.jobs runner that awaits an in-process
   * async task (for example a detached PTC run_code execution). The task
   * supplies run() returning a promise of { status, detail?, text?, result? }
   * and an optional cancel(reason). Terminal completion/failure emits exactly
   * one closed monitor event and wake; TTL expiry emits one deadline notice and
   * cancels the task; an explicit cancel emits one cancelled notice when
   * deliverCancel is true, while owner/session disposal or plugin unload stay
   * silent. No polling: settlement is driven by the task promise and one-shot
   * deadline timer.
   */
  async startTask(options = {}) {
    if (this.disposed) {
      throw createAsyncError('monitorRuntime is disposed because its plugin was unloaded', ASYNC_ERROR_CODES.MONITOR_UNAVAILABLE)
    }
    const agent = options.agent
    this.requireLiveAgent(agent)
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined || jobs === null || typeof jobs.start !== 'function') {
      throw createAsyncError(
        'monitorRuntime.startTask requires the dsh jobs service (ctx.jobs) as its runner; no background-job registry is composed here',
        ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      )
    }
    const task = options.task
    if (task === null || typeof task !== 'object' || typeof task.run !== 'function') {
      throw createAsyncError('monitorRuntime.startTask requires a task with a run() function', ASYNC_ERROR_CODES.MONITOR_INVALID)
    }
    if (task.cancel !== undefined && task.cancel !== null && typeof task.cancel !== 'function') {
      throw createAsyncError('monitorRuntime.startTask task.cancel must be a function when provided', ASYNC_ERROR_CODES.MONITOR_INVALID)
    }
    const ttlMs = this.resolveTtl(options.ttlMs)
    const label = normalizeText(options.label) ?? 'background task'
    const sourceType = normalizeText(options.sourceType) ?? 'task'
    const startedAt = Date.now()
    let resolveFinalize
    const rec = {
      id: undefined,
      jobId: undefined,
      ownerSessionId: String(agent.id),
      sourceType,
      label,
      ttlMs,
      startedAt,
      expiresAt: startedAt + ttlMs,
      status: 'running',
      nextLineIndex: 1,
      lineChain: Promise.resolve(),
      deadlineTimer: undefined,
      deadlineFired: false,
      cancelRequested: false,
      cancelReason: undefined,
      cancelSource: undefined,
      deliverCancel: options.deliverCancel === true,
      taskBacked: true,
      watcherEnded: false,
      finished: false,
      finalized: false,
      finalizeWork: Promise.resolve(),
      finalizePromise: new Promise((resolve) => { resolveFinalize = resolve }),
      resolveFinalize,
      child: undefined,
      killTimer: undefined,
      ws: undefined,
      lastTerminalEvent: undefined,
      startCallId: normalizeText(options.toolCallId),
      cancelWatcher: undefined,
      finishWatcher: undefined,
      job: undefined,
      internalWaitController: new AbortController(),
      internalWait: undefined,
    }
    rec.finalizePromise = new Promise((resolve) => { resolveFinalize = resolve })
    rec.resolveFinalize = resolveFinalize
    const outputLimitBytes = Number.isSafeInteger(options.outputLimitBytes) && options.outputLimitBytes > 0
      ? options.outputLimitBytes
      : undefined
    this.attachController(jobs)
    const description = normalizeText(options.description)
    const jobSpec = {
      kind: MONITOR_KIND,
      label,
      ...(description === undefined ? {} : { description }),
      owner: agent.id,
      ...(outputLimitBytes === undefined ? {} : { outputLimitBytes }),
      ...(rec.startCallId === undefined ? {} : {
        toolCall: { callId: rec.startCallId, rootCallId: normalizeText(options.rootCallId) ?? rec.startCallId },
      }),
      run: (job) => {
        rec.job = job
        rec.jobId = String(job.id)
        rec.id = String(job.id)
        return this.createTaskWatcher(rec, job, task)
      },
    }
    let jobId
    try {
      jobId = String(jobs.start(jobSpec))
    } catch (error) {
      throw createAsyncError('monitor failed to start its runner job: ' + errorMessage(error), ASYNC_ERROR_CODES.MONITOR_UNAVAILABLE)
    }
    rec.jobId = jobId
    rec.id = jobId
    this.records.set(jobId, rec)
    const deadlineTimer = setTimeout(() => {
      void this.handleDeadline(rec).catch((error) => {
        this.probe({ event: 'monitor-deadline-error', monitorId: rec.id, error: errorMessage(error) })
      })
    }, ttlMs)
    this.timers.set(jobId, deadlineTimer)
    rec.deadlineTimer = deadlineTimer
    if (typeof jobs.wait === 'function') {
      rec.internalWait = Promise.resolve(jobs.wait(jobId, ttlMs + 60000, agent.id, rec.internalWaitController.signal))
        .catch(() => {})
    }
    this.probe({
      event: 'monitor-start',
      monitorId: jobId,
      jobId,
      ownerSessionId: rec.ownerSessionId,
      sourceType,
      label,
      ttlMs,
      taskBacked: true,
    })
    return {
      monitor_id: jobId,
      job_id: jobId,
      source: rec.sourceType,
      status: 'running',
      ttl_ms: ttlMs,
      expires_at: rec.expiresAt,
      detail: 'Background task is watched as monitor ' + jobId + ' (ttl ' + String(ttlMs) + ' ms)',
    }
  }

  createTaskWatcher(rec, job, task) {
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    let ended = false
    const finish = (outcome) => {
      if (ended) return
      ended = true
      rec.watcherEnded = true
      rec.finalizeWork = Promise.resolve().then(async () => {
        try {
          resolveDone(outcome)
          await this.finishMonitor(rec, outcome)
        } catch (error) {
          this.probe({ event: 'monitor-finalize-error', monitorId: rec.id, error: errorMessage(error) })
          try {
            resolveDone(outcome)
          } catch {
            // Done is already resolved.
          }
        }
      })
    }
    Promise.resolve()
      .then(() => task.run({ job }))
      .then(
        (result) => finish(normalizeTaskOutcome(result)),
        (error) => finish({ status: 'failed', detail: 'task failed: ' + errorMessage(error) }),
      )
    rec.cancelWatcher = (reason) => {
      if (ended) return
      const cancelReason = String(reason ?? 'cancelled')
      rec.cancelReason = rec.cancelReason ?? cancelReason
      if (typeof task.cancel === 'function') {
        try {
          task.cancel(cancelReason)
        } catch (error) {
          this.probe({ event: 'monitor-task-cancel-error', monitorId: rec.id, error: errorMessage(error) })
        }
      }
    }
    rec.finishWatcher = (outcome) => finish(outcome)
    return {
      cancel: (reason) => {
        if (rec.cancelRequested) return
        rec.cancelRequested = true
        rec.cancelReason = repCancelReason(rec, reason)
        if (rec.cancelSource === undefined) {
          const text = String(reason ?? '')
          rec.cancelSource = /owner disposed|jobs service disposed|plugin disposed/i.test(text) ? 'dispose' : 'cancel'
        }
        if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher(rec.cancelReason)
      },
      done,
    }
  }

  createWatcher(rec, job, source, cwd) {
    let resolveDone
    const done = new Promise((resolve) => { resolveDone = resolve })
    let ended = false
    const buffers = { stdout: '', stderr: '' }
    let removeListeners = () => {}
    const cleanupHandles = () => {
      try {
        removeListeners()
      } catch {
        // Listener removal is best-effort.
      }
      if (rec.killTimer !== undefined) {
        clearTimeout(rec.killTimer)
        rec.killTimer = undefined
      }
      if (rec.child !== undefined) {
        this.childProcesses.delete(rec.child)
      }
      if (rec.ws !== undefined) {
        this.webSockets.delete(rec.ws)
      }
    }
    const queueLine = (text, channel) => {
      const lineIndex = rec.nextLineIndex++
      const at = Date.now()
      rec.lineChain = rec.lineChain
        .then(() => this.processLineEvent(rec, job, { lineIndex, text, channel, at }))
        .catch((error) => {
          this.probe({
            event: 'monitor-line-error',
            monitorId: rec.id,
            lineIndex,
            reason: errorMessage(error),
          })
        })
    }
    const finish = (outcome) => {
      if (ended) return
      ended = true
      rec.watcherEnded = true
      cleanupHandles()
      const drained = rec.lineChain.catch(() => {})
      rec.finalizeWork = drained.then(async () => {
        try {
          resolveDone(outcome)
          await this.finishMonitor(rec, outcome)
        } catch (error) {
          this.probe({ event: 'monitor-finalize-error', monitorId: rec.id, reason: errorMessage(error) })
          try {
            resolveDone(outcome)
          } catch {
            // Done already resolved.
          }
        }
      })
    }
    if (source.type === 'job') {
      const jobs = this.ctx.get('jobs')
      const targetId = source.jobId
      const queueMonitor = (spec) => {
        if (rec.finished || rec.finalized) return
        rec.lineChain = rec.lineChain
          .then(() => this.emitEvent(rec, { at: Date.now(), ...spec }))
          .catch((error) => {
            this.probe({ event: 'monitor-job-event-error', monitorId: rec.id, reason: errorMessage(error) })
          })
      }
      const queueHeartbeat = (jobView, note) => {
        const status = String(jobView?.status ?? 'unknown')
        const progress = typeof jobView?.progress === 'string' && jobView.progress !== '' ? jobView.progress : ''
        const detail = typeof jobView?.detail === 'string' && jobView.detail !== '' ? jobView.detail : ''
        const parts = ['job ' + targetId + ' status ' + status]
        if (progress !== '') parts.push('progress ' + progress)
        if (detail !== '') parts.push('detail ' + detail)
        if (typeof note === 'string' && note !== '') parts.push(note)
        const text = parts.join('; ')
        queueMonitor({
          eventKind: 'heartbeat',
          lineIndex: null,
          channel: null,
          text,
          rawBytes: Buffer.byteLength(text, 'utf8'),
          deliver: false,
          dedupeKey: rec.id + ':heartbeat:' + status + ':' + progress + ':' + detail,
        })
      }
      let outputOffset = 0
      const readNewOutput = () => {
        if (jobs === undefined || jobs === null || typeof jobs.readAt !== 'function') return
        try {
          const read = jobs.readAt(targetId, outputOffset, rec.ownerSessionId)
          outputOffset = Number(read?.next) || outputOffset
          for (const chunk of Array.isArray(read?.chunks) ? read.chunks : []) {
            const text = String(chunk?.text ?? '')
            if (text === '') continue
            for (const rawLine of text.split('\n')) {
              const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
              if (line === '') continue
              const lineIndex = rec.nextLineIndex++
              queueMonitor({
                eventKind: 'line',
                lineIndex,
                channel: chunk?.channel ?? 'log',
                text: line,
                rawBytes: Buffer.byteLength(line, 'utf8'),
                deliver: true,
                dedupeKey: rec.id + ':line:' + String(lineIndex),
              })
            }
          }
        } catch (error) {
          this.probe({ event: 'monitor-job-read-error', monitorId: rec.id, reason: errorMessage(error) })
        }
      }
      let targetView
      try {
        if (jobs === undefined || jobs === null || typeof jobs.get !== 'function') {
          throw new Error('ctx.jobs is unavailable')
        }
        targetView = jobs.get(targetId, rec.ownerSessionId)
      } catch (error) {
        finish({ status: 'failed', detail: 'watch job failed: ' + errorMessage(error) })
        rec.cancelWatcher = () => {}
        rec.finishWatcher = finish
        return {
          cancel: (reason) => {
            rec.cancelRequested = true
            rec.cancelReason = String(reason ?? 'cancelled')
          },
          done,
        }
      }
      let active = true
      let unsubscribe = () => {}
      const onJobEvent = (event) => {
        if (!active || event === null || typeof event !== 'object') return
        if (event.type === 'output' && String(event.id) === targetId) {
          readNewOutput()
          return
        }
        const jobView = event.job
        if (jobView === undefined || jobView === null || String(jobView.id) !== targetId) return
        if (event.type === 'progress' || event.type === 'stopping') {
          queueHeartbeat(jobView, event.type)
          return
        }
        if (event.type === 'registered') {
          queueHeartbeat(jobView, 'watching')
          return
        }
        if (event.type === 'detached') {
          // dsh 0.4 foreground promotion detaches an attached job; the watcher keeps its subscription and waits for settlement.
          return
        }
        if (event.type === 'settled') {
          const status = jobView.status === 'completed' ? 'completed' : jobView.status === 'killed' ? 'killed' : 'failed'
          const detail = typeof jobView.detail === 'string' && jobView.detail !== '' ? jobView.detail : 'job ' + String(jobView.status)
          active = false
          queueHeartbeat(jobView, 'settled')
          finish({ status, detail, ...(typeof jobView.exitCode === 'number' ? { exitCode: jobView.exitCode } : {}) })
        }
      }
      try {
        if (jobs?.events === undefined || typeof jobs.events.subscribe !== 'function') {
          throw new Error('ctx.jobs.events is unavailable')
        }
        unsubscribe = jobs.events.subscribe({ owner: rec.ownerSessionId }, onJobEvent)
      } catch (error) {
        finish({ status: 'failed', detail: 'watch job failed: ' + errorMessage(error) })
        rec.cancelWatcher = () => {}
        rec.finishWatcher = finish
        return {
          cancel: (reason) => {
            rec.cancelRequested = true
            rec.cancelReason = String(reason ?? 'cancelled')
          },
          done,
        }
      }
      removeListeners = () => {
        active = false
        try { unsubscribe() } catch { /* already removed */ }
      }
      outputOffset = Number(targetView?.output?.total) || 0
      rec.cancelWatcher = (reason) => {
        active = false
        try { unsubscribe() } catch { /* already removed */ }
        if (typeof rec.finishWatcher === 'function') {
          rec.finishWatcher({ status: 'killed', detail: 'cancelled: ' + String(rec.cancelReason ?? reason ?? 'cancelled') })
        }
      }
      rec.finishWatcher = finish
      if (targetView?.status === 'completed' || targetView?.status === 'failed' || targetView?.status === 'killed') {
        queueHeartbeat(targetView, 'already settled')
        finish({
          status: targetView.status === 'completed' ? 'completed' : 'failed',
          detail: typeof targetView.detail === 'string' ? targetView.detail : 'job ' + String(targetView.status),
          ...(typeof targetView.exitCode === 'number' ? { exitCode: targetView.exitCode } : {}),
        })
      } else {
        queueHeartbeat(targetView, 'watching')
      }
      return { cancel: rec.cancelWatcher, done }
    }
    if (source.type === 'command') {
      let child
      try {
        const spawnChild = this.childProcessFactory ?? spawn
        child = spawnChild(source.command, {
          cwd,
          shell: true,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        })
      } catch (error) {
        finish({ status: 'failed', detail: 'spawn failed: ' + errorMessage(error) })
      }
      if (child !== undefined) {
        rec.child = child
        this.childProcesses.add(child)
        const attach = (stream, channel) => {
          if (stream === undefined || stream === null || typeof stream.on !== 'function') return
          stream.setEncoding('utf8')
          stream.on('data', (chunk) => {
            buffers[channel] += String(chunk)
            let index
            while ((index = buffers[channel].indexOf('\n')) !== -1) {
              let line = buffers[channel].slice(0, index)
              if (line.endsWith('\r')) line = line.slice(0, -1)
              buffers[channel] = buffers[channel].slice(index + 1)
              queueLine(line, channel)
            }
          })
        }
        attach(child.stdout, 'stdout')
        attach(child.stderr, 'stderr')
        const flush = () => {
          for (const channel of ['stdout', 'stderr']) {
            if (buffers[channel].length === 0) continue
            let line = buffers[channel]
            buffers[channel] = ''
            if (line.endsWith('\r')) line = line.slice(0, -1)
            queueLine(line, channel)
          }
        }
        child.on('error', (error) => {
          this.probe({ event: 'monitor-process-error', monitorId: rec.id, reason: errorMessage(error) })
          flush()
          this.childProcesses.delete(child)
          if (rec.child === child) rec.child = undefined
          finish({ status: 'failed', detail: 'spawn error: ' + errorMessage(error) })
        })
        child.on('close', (code, signal) => {
          flush()
          this.childProcesses.delete(child)
          if (rec.child === child) rec.child = undefined
          if (rec.killTimer !== undefined) {
            clearTimeout(rec.killTimer)
            rec.killTimer = undefined
          }
          if (rec.deadlineFired || rec.cancelRequested) {
            finish({
              status: 'killed',
              detail: rec.deadlineFired ? 'monitor deadline reached' : 'cancelled: ' + String(rec.cancelReason ?? 'cancelled'),
              exitCode: typeof code === 'number' ? code : undefined,
            })
            return
          }
          const numericCode = typeof code === 'number' ? code : undefined
          finish({
            status: numericCode === 0 ? 'completed' : 'failed',
            detail: 'exit code: ' + String(numericCode ?? 'null') + (signal === null ? '' : ' (signal: ' + String(signal) + ')'),
            ...(numericCode === undefined ? {} : { exitCode: numericCode }),
          })
        })
        rec.cancelWatcher = (reason) => {
          if (ended) return
          rec.cancelReason = rec.cancelRequested || rec.deadlineFired
            ? (rec.cancelReason ?? String(reason ?? 'cancelled'))
            : String(reason ?? 'cancelled')
          this.killChildGroup(child, 'SIGTERM')
          if (rec.killTimer === undefined && rec.child === child) {
            rec.killTimer = setTimeout(() => {
              rec.killTimer = undefined
              if (rec.child === child) this.killChildGroup(child, 'SIGKILL')
            }, 250)
          }
        }
        removeListeners = () => {}
      } else {
        rec.cancelWatcher = () => {}
      }
    } else {
      const WS = this.webSocketFactory ?? globalThis.WebSocket
      let ws
      try {
        ws = new WS(source.url)
      } catch (error) {
        finish({ status: 'failed', detail: 'websocket open failed: ' + errorMessage(error) })
      }
      if (ws !== undefined) {
        rec.ws = ws
        this.webSockets.add(ws)
        const handlers = []
        const listen = (name, fn) => {
          if (typeof ws.addEventListener === 'function') {
            ws.addEventListener(name, fn)
            handlers.push(() => {
              try {
                ws.removeEventListener(name, fn)
              } catch {
                // Removal is best-effort.
              }
            })
          } else {
            const property = 'on' + name
            ws[property] = fn
            handlers.push(() => {
              if (ws[property] === fn) ws[property] = null
            })
          }
        }
        listen('message', (event) => {
          const raw = event?.data ?? event
          let text
          if (typeof raw === 'string') text = raw
          else if (Buffer.isBuffer(raw)) text = raw.toString('utf8')
          else if (raw instanceof ArrayBuffer) text = Buffer.from(raw).toString('utf8')
          else text = String(raw)
          let normalized = text.replace(/\r\n/g, '\n')
          if (normalized.endsWith('\n')) normalized = normalized.slice(0, -1)
          if (normalized.length === 0) return
          for (const line of normalized.split('\n')) {
            queueLine(line, 'stdout')
          }
        })
        listen('error', (event) => {
          const reason = event?.message ?? event?.error?.message ?? 'websocket error'
          if (!ended) {
            try {
              ws.close?.()
            } catch {
              // Close is best-effort.
            }
            finish({ status: 'failed', detail: 'websocket error: ' + String(reason) })
          }
        })
        listen('close', (event) => {
          this.webSockets.delete(ws)
          if (rec.ws === ws) rec.ws = undefined
          if (ended) return
          const code = event?.code ?? event?.wasClean
          if (rec.deadlineFired || rec.cancelRequested) {
            finish({
              status: 'killed',
              detail: rec.deadlineFired ? 'monitor deadline reached' : 'cancelled: ' + String(rec.cancelReason ?? 'cancelled'),
            })
            return
          }
          const clean = event?.wasClean === true || event?.code === 1000
          finish({
            status: clean ? 'completed' : 'failed',
            detail: 'websocket closed' + (event?.code === undefined ? '' : ' (code: ' + String(event.code) + ')'),
          })
        })
        removeListeners = () => {
          for (const remove of handlers) remove()
        }
        rec.cancelWatcher = (reason) => {
          if (ended) return
          rec.cancelReason = repCancelReason(rec, reason)
          try {
            ws.close?.(1000, 'monitor cancelled')
          } catch {
            // Closing a broken socket may throw; teardown still proceeds.
          }
          // A silent server may never deliver close; settle the producer immediately.
          finish({ status: 'killed', detail: 'cancelled: ' + String(rec.cancelReason) })
        }
      } else {
        rec.cancelWatcher = () => {}
      }
    }
    rec.finishWatcher = finish
    return {
      cancel: (reason) => {
        rec.cancelRequested = true
        rec.cancelReason = repCancelReason(rec, reason)
        if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher(rec.cancelReason)
      },
      done,
    }
  }

  killChildGroup(child, signal) {
    try {
      if (process.platform !== 'win32' && typeof child.pid === 'number' && child.pid > 0) {
        process.kill(-child.pid, signal)
      } else {
        child.kill(signal)
      }
    } catch {
      try {
        child.kill(signal)
      } catch {
        // Process may already have exited.
      }
    }
  }

  async processLineEvent(rec, job, line) {
    if (rec.finished) return
    if (rec.finalized) return
    if (job !== undefined && typeof job.append === 'function') {
      try {
        job.append(line.text + '\n', { channel: line.channel })
      } catch {
        // Job ring writes are diagnostic; the monitor event remains authoritative.
      }
    }
    await this.emitEvent(rec, {
      eventKind: 'line',
      lineIndex: line.lineIndex,
      channel: line.channel,
      text: line.text,
      at: line.at,
      rawBytes: Buffer.byteLength(line.text, 'utf8'),
      deliver: true,
      dedupeKey: rec.id + ':line:' + String(line.lineIndex),
    })
  }

  async emitEvent(rec, spec) {
    const at = spec.at ?? Date.now()
    let displayText = spec.text
    const rawBytes = spec.rawBytes ?? Buffer.byteLength(spec.text, 'utf8')
    let spillLocator = null
    if ((spec.eventKind === 'line' || rec.taskBacked === true) && rawBytes > this.cfg.eventMaxBytes) {
      const preview = truncateHeadUtf8(spec.text, this.cfg.eventMaxBytes)
      const spillStore = this.ctx.get('spillStore')
      let saved = null
      if (spillStore !== undefined && spillStore !== null && typeof spillStore.saveText === 'function') {
        try {
          saved = await spillStore.saveText({
            owner: { sessionId: rec.ownerSessionId },
            source: {
              kind: 'tool',
              toolName: 'monitor',
              callId: rec.startCallId ?? rec.id,
              label: 'monitor-output',
            },
            suggestedName: 'monitor-' + String(spec.eventKind ?? 'line') + '.txt',
            content: spec.text,
          })
        } catch (error) {
          this.probe({ event: 'monitor-spill-failed', monitorId: rec.id, reason: errorMessage(error) })
        }
      }
      if (saved !== null && typeof saved.locator === 'string' && saved.locator !== '') {
        spillLocator = saved.locator
        displayText = preview + '\n[monitor output truncated: ' + String(rawBytes) +
          ' bytes; full line stored at: ' + saved.locator +
          (typeof saved.retrievalHint === 'string' ? ' — ' + saved.retrievalHint : '') + ']'
      } else {
        displayText = preview + '\n[monitor output truncated: ' + String(rawBytes) + ' bytes]'
      }
    }
    const payload = {
      version: 1,
      monitorId: rec.id,
      jobId: rec.id,
      ownerSessionId: rec.ownerSessionId,
      sourceType: rec.sourceType,
      eventKind: spec.eventKind,
      lineIndex: spec.lineIndex ?? null,
      channel: spec.channel ?? null,
      text: displayText,
      rawBytes,
      spillLocator,
      at,
    }
    let recordSeq = null
    let projection = null
    const session = this.liveSession(rec.ownerSessionId)
    if (session !== undefined && this.appendRecord !== null) {
      try {
        recordSeq = this.appendRecord(session, MONITOR_EVENT_RECORD, payload)
        if (typeof this.readProjection === 'function') {
          const state = this.readProjection(session)
          if (state !== undefined && state !== null) {
            projection = {
              wakeCount: state.wakeCount,
              monitorEventCount: Array.isArray(state.monitorEvents) ? state.monitorEvents.length : null,
              monitorSummary: state.monitors?.[rec.id] ?? null,
            }
          }
        }
      } catch (error) {
        this.probe({ event: 'monitor-session-append-error', monitorId: rec.id, eventKind: spec.eventKind, reason: errorMessage(error) })
      }
    }
    const waiterEvent = {
      monitorId: rec.id,
      eventKind: spec.eventKind,
      lineIndex: spec.lineIndex ?? null,
      channel: spec.channel ?? null,
      text: displayText,
      seq: recordSeq,
    }
    rec.lastTerminalEvent = waiterEvent
    this.notifyWaiters(rec, waiterEvent)
    let wakeResult = null
    if (spec.deliver === true && session !== undefined && this.wake !== undefined) {
      const agent = this.liveAgent(rec.ownerSessionId)
      if (agent !== undefined) {
        try {
          wakeResult = await this.wake.deliver({
            agent,
            reason: 'monitor',
            sourceKind: 'monitor',
            text: this.formatWakeText(rec, spec.eventKind, spec.lineIndex ?? null, displayText),
            dedupeKey: spec.dedupeKey ?? (rec.id + ':' + spec.eventKind + ':' + String(spec.lineIndex ?? 0)),
            sourceEventSeq: recordSeq,
            metadata: {
              monitorId: rec.id,
              eventKind: spec.eventKind,
              lineIndex: spec.lineIndex ?? null,
              channel: spec.channel ?? null,
            },
          })
        } catch (error) {
          this.probe({ event: 'monitor-wake-error', monitorId: rec.id, eventKind: spec.eventKind, reason: errorMessage(error) })
        }
      }
    }
    this.probe({
      event: 'monitor-event',
      monitorId: rec.id,
      ownerSessionId: rec.ownerSessionId,
      sourceType: rec.sourceType,
      eventKind: spec.eventKind,
      lineIndex: spec.lineIndex ?? null,
      channel: spec.channel ?? null,
      text: displayText.slice(0, 300),
      rawBytes,
      spillLocator,
      recordType: MONITOR_EVENT_RECORD,
      recordSeq,
      wakeOutcome: wakeResult?.outcome ?? null,
      wakeRecordSeq: wakeResult?.recordSeq ?? null,
      projection,
      at,
    })
    return {
      recordSeq,
      eventKind: spec.eventKind,
      lineIndex: spec.lineIndex ?? null,
      channel: spec.channel ?? null,
      text: displayText,
      wakeOutcome: wakeResult?.outcome ?? null,
    }
  }

  formatWakeText(rec, eventKind, lineIndex, text) {
    if (eventKind === 'line') {
      return 'monitor ' + rec.id + ' line ' + String(lineIndex ?? 0) + ': ' + text
    }
    return 'monitor ' + rec.id + ' ' + eventKind + ': ' + text
  }

  async handleDeadline(rec) {
    if (rec.finished || rec.deadlineFired || rec.watcherEnded || rec.cancelRequested) return
    if (rec.deadlineTimer !== undefined) {
      clearTimeout(rec.deadlineTimer)
      rec.deadlineTimer = undefined
      this.timers.delete(rec.id)
    }
    rec.deadlineFired = true
    await rec.lineChain.catch(() => {})
    if (rec.finished) return
    const deadlineText = 'monitor ' + rec.id + ' deadline reached after ' + String(rec.ttlMs) +
      ' ms; the watcher stopped and will not restart automatically. Start a new monitor if you still need to watch.'
    await this.emitEvent(rec, {
      eventKind: 'deadline',
      lineIndex: null,
      channel: null,
      text: deadlineText,
      deliver: true,
      dedupeKey: rec.id + ':deadline',
      rawBytes: Buffer.byteLength(deadlineText, 'utf8'),
    })
    rec.cancelRequested = true
    rec.cancelReason = 'monitor deadline reached'
    if (rec.cancelSource === undefined) rec.cancelSource = 'deadline'
    if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher('monitor deadline reached')
    if (!rec.watcherEnded && rec.taskBacked !== true && rec.child === undefined && rec.ws === undefined && typeof rec.finishWatcher === 'function') {
      rec.finishWatcher({ status: 'killed', detail: 'monitor deadline reached' })
    }
    await rec.finalizePromise.catch(() => {})
  }

  async finishMonitor(rec, outcome) {
    if (rec.finished) return
    rec.finished = true
    if (rec.deadlineTimer !== undefined) {
      clearTimeout(rec.deadlineTimer)
      rec.deadlineTimer = undefined
      this.timers.delete(rec.id)
    }
    await rec.lineChain.catch(() => {})
    if (!rec.deadlineFired) {
      if (rec.cancelRequested) {
        rec.status = 'cancelled'
        const text = 'monitor ' + rec.id + ' cancelled (' + String(rec.cancelReason ?? 'cancelled') + ')'
        const deliver = rec.deliverCancel === true && rec.cancelSource === 'cancel'
        await this.emitEvent(rec, {
          eventKind: 'cancelled',
          lineIndex: null,
          channel: null,
          text,
          deliver,
          ...(deliver ? { dedupeKey: rec.id + ':cancelled' } : {}),
          rawBytes: Buffer.byteLength(text, 'utf8'),
        })
      } else {
        rec.status = outcome.status === 'completed' ? 'closed' : 'failed'
        const resultText = typeof outcome.text === 'string'
          ? outcome.text
          : typeof outcome.result === 'string' ? outcome.result : ''
        const base = 'monitor ' + rec.id + ' closed: ' + String(outcome.status)
          + (outcome.detail === undefined ? '' : ' (' + String(outcome.detail) + ')')
        const text = resultText.length > 0 ? base + '\n' + resultText : base
        await this.emitEvent(rec, {
          eventKind: 'closed',
          lineIndex: null,
          channel: null,
          text,
          deliver: true,
          dedupeKey: rec.id + ':closed',
          rawBytes: Buffer.byteLength(text, 'utf8'),
        })
      }
    } else {
      rec.status = 'deadline'
    }
    // Resolve any waiters still attached with the terminal summary.
    if (this.waiters.has(rec.id)) {
      this.notifyWaiters(rec, rec.lastTerminalEvent ?? {
        monitorId: rec.id,
        eventKind: rec.status === 'deadline' ? 'deadline' : rec.status === 'cancelled' ? 'cancelled' : 'closed',
        lineIndex: null,
        channel: null,
        text: '',
        seq: null,
      })
    }
    await this.releaseJob(rec)
    this.terminalRecords.set(rec.id, rec)
    while (this.terminalRecords.size > TERMINAL_MONITOR_HISTORY_LIMIT) {
      const oldest = this.terminalRecords.keys().next().value
      if (oldest === undefined) break
      this.terminalRecords.delete(oldest)
    }
    this.records.delete(rec.id)
    this.notifyChanged('settled', rec.id)
    if (rec.internalWaitController !== undefined) {
      try {
        rec.internalWaitController.abort()
      } catch {
        // Already aborted.
      }
    }
    this.probe({
      event: 'monitor-finalized',
      monitorId: rec.id,
      status: rec.status,
      outcome: outcome.status ?? null,
      detail: outcome.detail ?? null,
      ...this.stats(),
    })
    if (typeof rec.resolveFinalize === 'function') {
      rec.resolveFinalize()
      rec.resolveFinalize = undefined
    }
  }

  async releaseJob(rec) {
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined || jobs === null || rec.jobId === undefined) return
    try {
      if (typeof jobs.wait === 'function') {
        await jobs.wait(rec.jobId, 2000, rec.ownerSessionId)
      }
    } catch {
      // Owner disposal or service shutdown may already have dropped the job.
    }
    try {
      if (typeof jobs.remove === 'function') jobs.remove(rec.jobId, rec.ownerSessionId)
    } catch {
      // Removed already, still live, or owner gone: no visible orphan remains on unload.
    }
  }

  liveAgent(sessionId) {
    const agents = this.ctx.get('agents')
    if (agents === undefined || agents === null || typeof agents.get !== 'function') return undefined
    return agents.get(sessionId)
  }

  liveSession(sessionId) {
    const agent = this.liveAgent(sessionId)
    if (agent !== undefined && agent.session !== undefined) return agent.session
    const sessions = this.ctx.get('sessions')
    if (sessions !== undefined && sessions !== null && typeof sessions.get === 'function') {
      return sessions.get(sessionId)
    }
    return undefined
  }

  notifyWaiters(rec, event) {
    const set = this.waiters.get(rec.id)
    if (set === undefined || set.size === 0) return
    const snapshot = [...set]
    this.waiters.delete(rec.id)
    for (const waiter of snapshot) {
      try {
        waiter.resolve(event)
      } catch {
        // Waiters own their own resolution paths.
      }
    }
  }

  /** Public read view; ownerId fences access to the owning Session. */
  get(monitorId, ownerId) {
    const key = String(monitorId)
    const rec = this.records.get(key) ?? this.terminalRecords.get(key)
    if (rec === undefined) return undefined
    if (ownerId !== undefined && ownerId !== null && rec.ownerSessionId !== String(ownerId)) return undefined
    return viewOfRecord(rec)
  }

  /** List visible monitors for one owner (or all when omitted). */
  list(ownerId) {
    const rows = []
    for (const rec of this.records.values()) {
      if (ownerId !== undefined && ownerId !== null && rec.ownerSessionId !== String(ownerId)) continue
      rows.push(viewOfRecord(rec))
    }
    return rows
  }

  /** Wait for the next event or terminal summary of one monitor. */
  wait(monitorId, options = {}) {
    const key = String(monitorId)
    const rec = this.records.get(key) ?? this.terminalRecords.get(key)
    if (rec === undefined) {
      return Promise.reject(createAsyncError(
        'wait kind "monitor": no monitor "' + key + '" is visible; monitor ids are one-shot (use the delivered closing message and any promoted jobId with kind "job", or monitor/list a live monitor)',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      ))
    }
    if (options.agentId !== undefined && options.agentId !== null && rec.ownerSessionId !== String(options.agentId)) {
      return Promise.reject(createAsyncError(
        'wait kind "monitor": monitor "' + key + '" is not owned by this Agent',
        ASYNC_ERROR_CODES.WAIT_TARGET_UNAVAILABLE,
      ))
    }
    if (rec.status !== 'running') {
      return Promise.resolve(rec.lastTerminalEvent ?? {
        monitorId: rec.id,
        eventKind: rec.status === 'deadline' ? 'deadline' : rec.status === 'cancelled' ? 'cancelled' : rec.status === 'closed' ? 'closed' : 'failed',
        lineIndex: null,
        channel: null,
        text: '',
        seq: null,
      })
    }
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted === true) {
        reject(createAsyncError('monitor wait aborted', ASYNC_ERROR_CODES.WAIT_ABORTED))
        return
      }
      let finished = false
      const waiter = {}
      const cleanup = () => {
        const set = this.waiters.get(rec.id)
        if (set !== undefined) {
          set.delete(waiter)
          if (set.size === 0) this.waiters.delete(rec.id)
        }
        if (options.signal !== undefined && options.signal !== null) {
          options.signal.removeEventListener('abort', onAbort)
        }
      }
      const onAbort = () => {
        if (finished) return
        finished = true
        cleanup()
        reject(createAsyncError('monitor wait aborted', ASYNC_ERROR_CODES.WAIT_ABORTED))
      }
      waiter.resolve = (event) => {
        if (finished) return
        finished = true
        cleanup()
        resolve(event)
      }
      let set = this.waiters.get(rec.id)
      if (set === undefined) {
        set = new Set()
        this.waiters.set(rec.id, set)
      }
      set.add(waiter)
      if (options.signal !== undefined && options.signal !== null) {
        options.signal.addEventListener('abort', onAbort, { once: true })
      }
    })
  }

  /** Cancel one monitor owned by the calling Agent; awaits process stop and settlement. */
  async cancel(monitorId, options = {}) {
    const key = String(monitorId)
    const rec = this.records.get(key)
    if (rec === undefined) {
      return {
        monitor_id: key,
        cancelled: false,
        status: 'not-found',
        detail: 'Monitor "' + key + '" is not active',
      }
    }
    if (options.agentId !== undefined && options.agentId !== null && rec.ownerSessionId !== String(options.agentId)) {
      return {
        monitor_id: key,
        cancelled: false,
        status: 'foreign',
        detail: 'Monitor "' + key + '" is not owned by the calling Session',
      }
    }
    if (rec.finished || rec.watcherEnded) {
      return {
        monitor_id: key,
        cancelled: true,
        status: rec.status,
        detail: 'Monitor "' + key + '" already ended with status ' + rec.status,
      }
    }
    rec.cancelRequested = true
    rec.cancelReason = normalizeText(options.reason) ?? 'cancelled by monitor_cancel'
    if (rec.cancelSource === undefined) rec.cancelSource = normalizeText(options.cancelSource) ?? 'cancel'
    if (rec.deadlineTimer !== undefined) {
      clearTimeout(rec.deadlineTimer)
      rec.deadlineTimer = undefined
      this.timers.delete(rec.id)
    }
    if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher(rec.cancelReason)
    if (!rec.watcherEnded && rec.taskBacked !== true && rec.child === undefined && rec.ws === undefined && typeof rec.finishWatcher === 'function') {
      rec.finishWatcher({ status: 'killed', detail: 'cancelled: ' + rec.cancelReason })
    }
    await rec.finalizePromise.catch(() => {})
    this.probe({
      event: 'monitor-cancel',
      monitorId: key,
      ownerSessionId: rec.ownerSessionId,
      cancelled: true,
      status: rec.status,
      ...this.stats(),
    })
    return {
      monitor_id: key,
      cancelled: true,
      status: rec.status,
      detail: 'Monitor "' + key + '" cancelled',
    }
  }

  /** Cascade stop for Agent/Session disposal; stops processes immediately. */
  cancelByOwner(ownerSessionId, reason) {
    const key = String(ownerSessionId)
    let count = 0
    for (const rec of [...this.records.values()]) {
      if (rec.ownerSessionId !== key) continue
      if (rec.finished || rec.watcherEnded) continue
      rec.cancelRequested = true
      rec.cancelReason = String(reason)
      if (rec.cancelSource === undefined) rec.cancelSource = 'owner'
      if (rec.deadlineTimer !== undefined) {
        clearTimeout(rec.deadlineTimer)
        rec.deadlineTimer = undefined
        this.timers.delete(rec.id)
      }
      if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher(rec.cancelReason)
      if (!rec.watcherEnded && rec.taskBacked !== true && rec.child === undefined && rec.ws === undefined && typeof rec.finishWatcher === 'function') {
        rec.finishWatcher({ status: 'killed', detail: 'cancelled: ' + rec.cancelReason })
      }
      count += 1
    }
    return count
  }

  /** Dispose every monitor, watcher process/socket, timer, waiter, and job; idempotent. */
  dispose() {
    if (this.disposePromise !== undefined) return this.disposePromise
    this.disposed = true
    const before = this.stats()
    const pending = []
    for (const rec of [...this.records.values()]) {
      rec.cancelRequested = true
      rec.cancelReason = 'plugin disposed'
      if (rec.cancelSource === undefined) rec.cancelSource = 'dispose'
      if (rec.deadlineTimer !== undefined) {
        clearTimeout(rec.deadlineTimer)
        rec.deadlineTimer = undefined
        this.timers.delete(rec.id)
      }
      if (typeof rec.cancelWatcher === 'function') rec.cancelWatcher('plugin disposed')
      if (!rec.watcherEnded && rec.taskBacked !== true && rec.child === undefined && rec.ws === undefined && typeof rec.finishWatcher === 'function') {
        rec.finishWatcher({ status: 'killed', detail: 'cancelled: plugin disposed' })
      }
      pending.push(rec.finalizePromise.catch(() => {}))
    }
    this.disposePromise = (async () => {
      if (pending.length > 0) {
        let guardTimer
        const guard = new Promise((resolve) => {
          guardTimer = setTimeout(resolve, 3000)
          guardTimer.unref?.()
        })
        await Promise.race([Promise.allSettled(pending), guard])
        clearTimeout(guardTimer)
      }
      for (const child of [...this.childProcesses]) this.killChildGroup(child, 'SIGKILL')
      for (const ws of [...this.webSockets]) {
        try {
          ws.close?.(1001, 'monitor plugin disposed')
        } catch {
          // Closing is best-effort during teardown.
        }
      }
      if (this.controllerDisposer !== undefined) {
        try {
          this.controllerDisposer()
        } catch {
          // Controller detach is idempotent.
        }
        this.controllerDisposer = undefined
      }
      for (const timer of [...this.timers.values()]) clearTimeout(timer)
      for (const rec of [...this.records.values()]) {
        if (rec.killTimer !== undefined) clearTimeout(rec.killTimer)
        if (typeof rec.resolveFinalize === 'function') rec.resolveFinalize()
      }
      this.records.clear()
      this.terminalRecords.clear()
      this.timers.clear()
      this.childProcesses.clear()
      this.webSockets.clear()
      const waiters = [...this.waiters.values()].flatMap((set) => [...set])
      this.waiters.clear()
      const error = createAsyncError('monitor wait ended because its plugin was unloaded', ASYNC_ERROR_CODES.WAIT_CANCELLED)
      for (const waiter of waiters) {
        try {
          waiter.reject?.(error)
        } catch {
          // Best-effort cleanup during teardown.
        }
      }
      const after = this.stats()
      this.probe({ event: 'monitors-dispose', before, after })
      return after
    })()
    return this.disposePromise
  }
}

function repCancelReason(rec, reason) {
  if (rec.cancelReason !== undefined && rec.cancelReason !== null) return rec.cancelReason
  return String(reason ?? 'cancelled')
}
