/**
 * Auto-background coordinator for PTC run_code.
 *
 * One-shot wall-clock deadline (default 5 minutes, 300000 ms; 0 disables) that
 * detaches a still-running run_code sandbox into a background monitor without
 * blocking the current Turn. The preferred carrier is the optional Step 5A
 * monitorRuntime service (`startTask`, backed by ctx.jobs, with monitor
 * SessionEvent projection and one-time wakeRuntime delivery). When Step 5A is not
 * mounted the coordinator degrades explicitly to the native ctx.jobs registry
 * (`ptc-background`, delivered once by dsh-tool-jobs and visible in the
 * Jobs UI); when no runner exists at all it logs a capability probe and keeps
 * the original blocking behavior.
 *
 * No polling: only one one-shot deadline timer per run and event/promise
 * callbacks. Disposing the coordinator cancels every tracked background run,
 * clears timers and removes settled fallback job records.
 */

export const DEFAULT_AUTO_BACKGROUND_MS = 300000
export const AUTO_BACKGROUND_SETTLE_GRACE_MS = 500
export const DEFAULT_AUTO_BACKGROUND_MONITOR_TTL_MS = 0
export const MAX_AUTO_BACKGROUND_MONITOR_TTL_MS = 1800000
export const PTC_BACKGROUND_JOB_KIND = 'ptc-background'

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Validate auto-background configuration.
 * @param {object} [config]
 * @returns {{ autoBackgroundAfterMs: number, autoBackgroundMonitorTtlMs: number }}
 */
export function normalizeBackgroundConfig(config = {}) {
  const rawAfter = config?.autoBackgroundAfterMs
  let autoBackgroundAfterMs = DEFAULT_AUTO_BACKGROUND_MS
  if (rawAfter !== undefined && rawAfter !== null) {
    if (typeof rawAfter !== 'number' || !Number.isSafeInteger(rawAfter) || rawAfter < 0) {
      throw new Error(
        'dsh-plugin-ptc-quickjs: autoBackgroundAfterMs must be 0 (disabled) or a positive safe integer',
      )
    }
    autoBackgroundAfterMs = rawAfter
  }
  const rawTtl = config?.autoBackgroundMonitorTtlMs
  let autoBackgroundMonitorTtlMs = DEFAULT_AUTO_BACKGROUND_MONITOR_TTL_MS
  if (rawTtl !== undefined && rawTtl !== null && rawTtl !== 0) {
    if (typeof rawTtl !== 'number' || !Number.isSafeInteger(rawTtl)
      || rawTtl < 1 || rawTtl > MAX_AUTO_BACKGROUND_MONITOR_TTL_MS) {
      throw new Error(
        'dsh-plugin-ptc-quickjs: autoBackgroundMonitorTtlMs must be 0 (use the 5A monitor default) or a positive safe integer within 1..'
        + String(MAX_AUTO_BACKGROUND_MONITOR_TTL_MS),
      )
    }
    autoBackgroundMonitorTtlMs = rawTtl
  }
  return { autoBackgroundAfterMs, autoBackgroundMonitorTtlMs }
}

/** Human- and model-readable handle returned immediately by a backgrounded run_code call. */
export function formatBackgroundHandleText(handle, timeoutMs) {
  const id = handle.monitor_id ?? handle.job_id
  const lines = [
    'run_code did not finish within ' + String(timeoutMs) + ' ms and was moved to background monitor '
      + String(id) + ' (job ' + String(handle.job_id) + ').',
    'The current Turn is free to continue; this call no longer blocks it.',
  ]
  if (handle.mode === 'monitor') {
    lines.push(
      'Check once while it is running with wait kind "monitor" target "' + String(id) + '"; cancel with monitor_cancel monitor_id "' + String(id) + '" or job_kill job_id "' + String(id) + '".',
      'Monitor ids are one-shot: after the closing message is delivered, do not call job_output or wait on a closed monitor id. If the closing result was a nested background promotion (for example {"kind":"promoted","jobId":"bash-..."}), wait on that promoted jobId with wait kind "job" or job_output job_id instead.',
      'The result, failure, timeout, or cancellation is delivered once to this session and is visible in the async projection and the native Jobs panel.',
    )
  } else {
    lines.push(
      'Step 5A async layer is not mounted: degraded to native dsh jobs fallback without async monitor state.',
      'Check once with job_output job_id "' + String(id) + '" or job_list; cancel with job_kill job_id "' + String(id) + '".',
      'The result, failure, or cancellation arrives once as a native job notice and is visible in the native Jobs panel.',
    )
  }
  if (handle.ttl_ms !== undefined && handle.expires_at !== undefined) {
    lines.push('Monitor TTL: ' + String(handle.ttl_ms) + ' ms (expires at ' + String(handle.expires_at) + ').')
  }
  return lines.join('\n')
}

/**
 * Deadline/detach coordinator owned by one ptc-quickjs plugin instance.
 */
export class PtcBackgroundManager {
  constructor(options = {}) {
    if (options.ctx === undefined || options.ctx === null) throw new Error('PtcBackgroundManager requires ctx')
    this.ctx = options.ctx
    const bg = normalizeBackgroundConfig(options.cfg ?? {})
    this.autoBackgroundAfterMs = bg.autoBackgroundAfterMs
    this.autoBackgroundMonitorTtlMs = bg.autoBackgroundMonitorTtlMs
    this.probe = typeof options.probe === 'function' ? options.probe : () => {}
    /** @type {Set<object>} */
    this.timers = new Set()
    /** @type {Map<string, object>} */
    this.records = new Map()
    this.disposed = false
  }

  stats() {
    return {
      autoBackgroundAfterMs: this.autoBackgroundAfterMs,
      backgrounds: this.records.size,
      timers: this.timers.size,
      disposed: this.disposed,
    }
  }

  monitorService() {
    const monitors = this.ctx.get('monitorRuntime')
    if (monitors === undefined || monitors === null || typeof monitors.startTask !== 'function') return null
    return monitors
  }

  jobsService() {
    const jobs = this.ctx.get('jobs')
    if (jobs === undefined || jobs === null || typeof jobs.start !== 'function') return null
    return jobs
  }

  /**
   * Wait for an in-flight run, detaching it to background when the one-shot
   * deadline passes first. Returns `{ backgrounded: true, handle }` or
   * `{ backgrounded: false, raw }` after the run settles normally/reduces.
   */
  async awaitWithDeadline(input) {
    if (this.disposed || this.autoBackgroundAfterMs <= 0) {
      return { backgrounded: false, raw: await input.completion }
    }
    let timer
    let timerFired = false
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        timerFired = true
        this.timers.delete(timer)
        resolve({ kind: 'deadline' })
      }, this.autoBackgroundAfterMs)
      this.timers.add(timer)
    })
    const race = await Promise.race([
      input.completion.then((raw) => ({ kind: 'done', raw })),
      deadline,
    ])
    if (race.kind === 'done') {
      clearTimeout(timer)
      this.timers.delete(timer)
      return { backgrounded: false, raw: race.raw }
    }
    // A nested tool (such as bash reaching its 300000ms foreground timeout)
    // can resolve the program a few milliseconds after this deadline. Give a
    // short one-shot grace so that normal result (often a promoted job handle)
    // returns inline instead of racing into a monitor that closes immediately.
    if (this.monitorService() !== null || this.jobsService() !== null) {
      let graceTimer
      const grace = new Promise((resolve) => {
        graceTimer = setTimeout(() => {
          this.timers.delete(graceTimer)
          resolve({ kind: 'grace-expired' })
        }, AUTO_BACKGROUND_SETTLE_GRACE_MS)
        this.timers.add(graceTimer)
      })
      let late
      try {
        late = await Promise.race([
          input.completion.then((raw) => ({ kind: 'done', raw })),
          grace,
        ])
      } finally {
        clearTimeout(graceTimer)
        this.timers.delete(graceTimer)
      }
      if (late.kind === 'done') return { backgrounded: false, raw: late.raw }
    }
    const handle = await this.tryDetach(input)
    if (handle === null) {
      this.probe({
        event: 'auto-background-unavailable',
        sessionId: input.sessionId ?? null,
        callId: input.callId ?? null,
        timeoutMs: this.autoBackgroundAfterMs,
        hasMonitors: this.monitorService() !== null,
        hasJobs: this.jobsService() !== null,
        timerFired,
      })
      return { backgrounded: false, raw: await input.completion }
    }
    return { backgrounded: true, handle }
  }

  async tryDetach(input) {
    if (this.disposed) return null
    const monitorService = this.monitorService()
    if (monitorService !== null) {
      try {
        return await this.detachToMonitor(monitorService, input)
      } catch (error) {
        this.probe({
          event: 'auto-background-monitor-failed',
          sessionId: input.sessionId ?? null,
          callId: input.callId ?? null,
          reason: errorMessage(error),
        })
      }
    }
    const jobs = this.jobsService()
    if (jobs !== null) {
      try {
        return this.detachToJobs(jobs, input)
      } catch (error) {
        this.probe({
          event: 'auto-background-jobs-failed',
          sessionId: input.sessionId ?? null,
          callId: input.callId ?? null,
          reason: errorMessage(error),
        })
      }
    }
    return null
  }

  async detachToMonitor(monitors, input) {
    const agent = input.agent
    if (agent === undefined || agent === null || agent.id === undefined) {
      throw new Error('auto-background monitor requires the live initiating Agent')
    }
    let record
    let resolveDone
    const donePromise = new Promise((resolve) => { resolveDone = resolve })
    const task = {
      cancel: (reason) => {
        if (record !== undefined) record.cancelRequested = true
        if (typeof input.cancel === 'function') input.cancel(reason ?? 'background monitor cancelled')
        else input.controller?.abort(new Error(reason ?? 'background monitor cancelled'))
      },
      run: async () => {
        try {
          const raw = await input.completion
          return await input.finalize(raw, { mode: 'monitor' })
        } finally {
          if (typeof input.cleanup === 'function') input.cleanup()
          if (record !== undefined) this.records.delete(record.key)
          resolveDone()
        }
      },
    }
    const started = await monitors.startTask({
      agent,
      label: input.label ?? 'run_code background',
      sourceType: input.sourceType ?? 'ptc',
      ...(this.autoBackgroundMonitorTtlMs > 0 ? { ttlMs: this.autoBackgroundMonitorTtlMs } : {}),
      toolCallId: input.callId,
      rootCallId: input.rootCallId,
      deliverCancel: true,
      ...(Number.isSafeInteger(input.outputLimitBytes) && input.outputLimitBytes > 0
        ? { outputLimitBytes: input.outputLimitBytes }
        : {}),
      task,
    })
    const handle = {
      mode: 'monitor',
      monitor_id: started.monitor_id,
      job_id: started.job_id,
      source: started.source ?? input.sourceType ?? 'ptc',
      status: started.status ?? 'running',
      ...(started.ttl_ms === undefined ? {} : { ttl_ms: started.ttl_ms }),
      ...(started.expires_at === undefined ? {} : { expires_at: started.expires_at }),
      ...(started.detail === undefined ? {} : { detail: started.detail }),
    }
    record = {
      key: 'monitor:' + String(handle.monitor_id),
      adapter: 'monitor',
      monitorId: handle.monitor_id,
      jobId: handle.job_id,
      sessionId: input.sessionId,
      agentId: String(agent.id),
      handle,
      cancelRequested: false,
      donePromise,
      cancel: (reason) => {
        if (typeof input.cancel === 'function') input.cancel(reason)
        else input.controller?.abort(new Error(reason))
      },
    }
    this.records.set(record.key, record)
    if (typeof input.onStarted === 'function') input.onStarted(handle)
    this.probe({
      event: 'auto-background-started',
      adapter: 'monitor',
      sessionId: input.sessionId ?? null,
      agentId: record.agentId,
      callId: input.callId ?? null,
      monitorId: handle.monitor_id,
      jobId: handle.job_id,
      timeoutMs: this.autoBackgroundAfterMs,
    })
    return handle
  }

  detachToJobs(jobs, input) {
    const agent = input.agent
    if (agent === undefined || agent === null || agent.id === undefined) {
      throw new Error('auto-background jobs fallback requires the live initiating Agent')
    }
    let record
    let resolveDone
    const donePromise = new Promise((resolve) => { resolveDone = resolve })
    let jobId
    const jobSpec = {
      kind: PTC_BACKGROUND_JOB_KIND,
      label: input.label ?? 'run_code background',
      owner: agent.id,
      ...(Number.isSafeInteger(input.outputLimitBytes) && input.outputLimitBytes > 0
        ? { outputLimitBytes: input.outputLimitBytes }
        : {}),
      toolCall: {
        callId: String(input.callId ?? ''),
        rootCallId: String(input.rootCallId ?? input.callId ?? ''),
      },
      run: (job) => {
        if (typeof job.updateProgress === 'function') job.updateProgress('run_code background running')
        const done = input.completion.then(async (raw) => {
          try {
            const outcome = await input.finalize(raw, { mode: 'jobs' })
            const resultText = outcome.result ?? outcome.text
            return {
              status: outcome.status,
              ...(typeof outcome.detail === 'string' ? { detail: outcome.detail } : {}),
              ...(typeof resultText === 'string' ? { result: resultText } : {}),
            }
          } catch (error) {
            return { status: 'failed', detail: 'background finalize failed: ' + errorMessage(error) }
          } finally {
            if (typeof input.cleanup === 'function') input.cleanup()
            if (record !== undefined) this.records.delete(record.key)
            resolveDone()
          }
        }, (error) => {
          if (typeof input.cleanup === 'function') input.cleanup()
          if (record !== undefined) this.records.delete(record.key)
          resolveDone()
          return { status: 'failed', detail: errorMessage(error) }
        })
        return {
          cancel: (reason) => {
            if (record !== undefined) record.cancelRequested = true
            if (typeof input.cancel === 'function') input.cancel(reason ?? 'background job cancelled')
            else input.controller?.abort(new Error(reason ?? 'background job cancelled'))
          },
          done,
        }
      },
    }
    jobId = String(jobs.start(jobSpec))
    const handle = {
      mode: 'jobs',
      monitor_id: jobId,
      job_id: jobId,
      source: input.sourceType ?? 'ptc',
      status: 'running',
      detail: 'Background job "' + jobId + '" started (native dsh jobs fallback for run_code)',
    }
    record = {
      key: 'jobs:' + jobId,
      adapter: 'jobs',
      monitorId: jobId,
      jobId,
      sessionId: input.sessionId,
      agentId: String(agent.id),
      handle,
      cancelRequested: false,
      donePromise,
      cancel: (reason) => {
        if (typeof input.cancel === 'function') input.cancel(reason)
        else input.controller?.abort(new Error(reason))
      },
    }
    this.records.set(record.key, record)
    if (typeof input.onStarted === 'function') input.onStarted(handle)
    this.probe({
      event: 'auto-background-started',
      adapter: 'jobs',
      sessionId: input.sessionId ?? null,
      agentId: record.agentId,
      callId: input.callId ?? null,
      monitorId: handle.monitor_id,
      jobId: handle.job_id,
      timeoutMs: this.autoBackgroundAfterMs,
      degraded: 'step-5a-absent',
    })
    return handle
  }

  async cancelRecord(record, reason, options = {}) {
    if (record === undefined) return { cancelled: false, status: 'not-found', detail: 'background run is not active' }
    const notify = options.notify !== false
    if (record.adapter === 'monitor') {
      const monitors = this.monitorService()
      if (monitors !== null) {
        try {
          return await monitors.cancel(record.monitorId, {
            agentId: record.agentId,
            reason: String(reason ?? 'cancelled'),
            cancelSource: notify ? 'cancel' : 'dispose',
          })
        } catch (error) {
          this.probe({ event: 'auto-background-cancel-error', adapter: record.adapter, monitorId: record.monitorId, reason: errorMessage(error) })
        }
      }
      record.cancel(String(reason ?? 'cancelled'))
      return { monitor_id: record.monitorId, cancelled: true, status: 'cancelled', detail: 'cancelled' }
    }
    const jobs = this.jobsService()
    if (jobs !== null && typeof jobs.kill === 'function') {
      try {
        const outcome = jobs.kill(record.jobId, record.agentId, String(reason ?? 'cancelled'))
        return {
          monitor_id: record.monitorId,
          cancelled: outcome === 'requested',
          status: outcome === 'requested' ? 'stopping' : 'already-finished',
          detail: outcome === 'requested' ? 'cancellation requested' : 'already finished',
        }
      } catch (error) {
        this.probe({ event: 'auto-background-cancel-error', adapter: record.adapter, jobId: record.jobId, reason: errorMessage(error) })
      }
    }
    record.cancel(String(reason ?? 'cancelled'))
    return { monitor_id: record.monitorId, cancelled: true, status: 'cancelled', detail: 'cancelled' }
  }

  async cancelByHandle(handle, reason, options = {}) {
    if (handle === undefined || handle === null) return { cancelled: false, status: 'not-found', detail: 'no background handle' }
    const record = this.records.get((handle.mode === 'monitor' ? 'monitor:' : 'jobs:') + String(handle.monitor_id))
    return await this.cancelRecord(record, reason, options)
  }

  cancelForSession(sessionId, reason) {
    const key = String(sessionId)
    const pending = []
    for (const record of [...this.records.values()]) {
      if (record.sessionId === undefined || String(record.sessionId) !== key) continue
      pending.push(this.cancelRecord(record, String(reason ?? 'session disposed'), { notify: false }))
    }
    return Promise.allSettled(pending)
  }

  /** Cancel all tracked backgrounds, clear timers, and clean settled fallback job records. */
  dispose(reason = 'dsh-plugin-ptc-quickjs unloaded') {
    if (this.disposed) return Promise.resolve(this.stats())
    this.disposed = true
    for (const timer of [...this.timers]) clearTimeout(timer)
    this.timers.clear()
    const records = [...this.records.values()]
    const pending = records.map((record) => this.cancelRecord(record, reason, { notify: false }))
    const jobsForWait = this.jobsService()
    for (const record of records) {
      if (record.adapter !== 'jobs') continue
      if (jobsForWait !== null && typeof jobsForWait.wait === 'function') {
        pending.push(Promise.resolve(jobsForWait.wait(record.jobId, 1000, record.agentId)).catch(() => {}))
      } else if (record.donePromise !== undefined) {
        pending.push(record.donePromise.catch(() => {}))
      }
    }
    return (async () => {
      if (pending.length > 0) {
        let guardTimer
        const guard = new Promise((resolve) => {
          guardTimer = setTimeout(resolve, 3000)
          guardTimer.unref?.()
        })
        await Promise.race([Promise.allSettled(pending), guard])
        clearTimeout(guardTimer)
      }
      const jobs = this.jobsService()
      if (jobs !== null && typeof jobs.remove === 'function') {
        for (const record of records) {
          if (record.adapter !== 'jobs') continue
          try {
            const view = jobs.get(record.jobId, record.agentId)
            if (view?.status === 'completed' || view?.status === 'failed' || view?.status === 'killed') {
              jobs.remove(record.jobId, record.agentId)
            }
          } catch {
            // Owner/service teardown may already have dropped the record.
          }
        }
      }
      for (const record of records) {
        if (typeof record.cancel === 'function') record.cancel(String(reason))
        this.records.delete(record.key)
      }
      this.probe({ event: 'auto-background-dispose', reason: String(reason), remainingBackgrounds: this.records.size, timers: this.timers.size })
      return this.stats()
    })()
  }
}
