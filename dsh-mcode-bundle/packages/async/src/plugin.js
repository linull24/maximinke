/**
 * Plugin assembly for dsh-plugin-async.
 *
 * The factory receives dsh runtime imports (defineTool, createUserMessage,
 * appendPluginRecord) so the pure service modules stay unit-testable without
 * the dsh workspace installed. index.js is the production entry.
 */

import { appendFileSync } from 'node:fs'
import { ASYNC_ERROR_CODES, createAsyncError, errorMessage } from './errors.js'
import { Monitors } from './monitors.js'
import { createAsyncProjectionDefinition } from './projection.js'
import { WaitService, WAIT_KINDS } from './wait-service.js'
import { WakeService } from './wake.js'

export const PLUGIN_NAME = 'dsh-plugin-async'

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: PLUGIN_NAME, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification diagnostics must never break plugin activation or a turn.
  }
}

/** Normalize and validate plugin configuration. */
export function normalizeConfig(config = {}) {
  const positive = (value, fallback, name) => {
    if (value === undefined || value === null) return fallback
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('dsh-plugin-async: ' + name + ' must be a positive integer')
    return value
  }
  const natural = (value, fallback, name) => {
    if (value === undefined || value === null) return fallback
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('dsh-plugin-async: ' + name + ' must be a non-negative integer')
    return value
  }
  const waitMinTimeoutMs = positive(config.waitMinTimeoutMs, 1000, 'waitMinTimeoutMs')
  const waitMaxTimeoutMs = positive(config.waitMaxTimeoutMs, 3600000, 'waitMaxTimeoutMs')
  if (waitMinTimeoutMs > waitMaxTimeoutMs) {
    throw new Error('dsh-plugin-async: waitMinTimeoutMs must not exceed waitMaxTimeoutMs')
  }
  const waitDefaultTimeoutMs = positive(config.waitDefaultTimeoutMs, 300000, 'waitDefaultTimeoutMs')
  if (waitDefaultTimeoutMs < waitMinTimeoutMs || waitDefaultTimeoutMs > waitMaxTimeoutMs) {
    throw new Error('dsh-plugin-async: waitDefaultTimeoutMs must be within the configured wait range')
  }
  const monitorDefaultTtlMs = positive(config.monitorDefaultTtlMs, 1800000, 'monitorDefaultTtlMs')
  const monitorMaxTtlMs = positive(config.monitorMaxTtlMs, 1800000, 'monitorMaxTtlMs')
  if (monitorDefaultTtlMs > monitorMaxTtlMs) {
    throw new Error('dsh-plugin-async: monitorDefaultTtlMs must not exceed monitorMaxTtlMs')
  }
  const monitorEventMaxBytes = positive(config.monitorEventMaxBytes, 2048, 'monitorEventMaxBytes')
  const wakeMaxConsecutiveWakes = natural(config.wakeMaxConsecutiveWakes, 5, 'wakeMaxConsecutiveWakes')
  const wakeDedupeWindowMs = natural(config.wakeDedupeWindowMs, 30000, 'wakeDedupeWindowMs')
  const wakeBackoffMs = natural(config.wakeBackoffMs, 0, 'wakeBackoffMs')
  return {
    enabled: config.enabled !== false,
    probeFile: typeof config.probeFile === 'string' ? config.probeFile : '',
    waitMinTimeoutMs,
    waitMaxTimeoutMs,
    waitDefaultTimeoutMs,
    monitorDefaultTtlMs,
    monitorMaxTtlMs,
    monitorEventMaxBytes,
    wakeMaxConsecutiveWakes,
    wakeDedupeWindowMs,
    wakeBackoffMs,
    silentTurns: config.silentTurns !== false,
  }
}

/** Root service exposed as asyncRuntime, grouping the wait/monitors/wake sub-services. */
export class AsyncService {
  constructor(parts) {
    this.wait = parts.wait
    this.monitors = parts.monitors
    this.wake = parts.wake
    this.projectionHandle = parts.projectionHandle
  }

  /** Read the async projection state (also exposed as a Web wire view) for one Session. */
  projectionState(session) {
    try {
      return this.projectionHandle.stateOf(session)
    } catch {
      return undefined
    }
  }

  /** Combined diagnostics snapshot. */
  stats() {
    return {
      wait: this.wait.stats(),
      monitors: this.monitors.stats(),
      wake: this.wake.stats(),
    }
  }
}

/**
 * Build the plugin object bound to the supplied dsh runtime helpers.
 * @param {{ defineTool: Function, createUserMessage: Function, appendPluginRecord: Function }} deps
 */
export function createAsyncPlugin(deps = {}) {
  const { defineTool, createUserMessage, appendPluginRecord } = deps
  if (typeof defineTool !== 'function') throw new Error('dsh-plugin-async requires defineTool')
  if (typeof createUserMessage !== 'function') throw new Error('dsh-plugin-async requires createUserMessage')
  if (typeof appendPluginRecord !== 'function') throw new Error('dsh-plugin-async requires appendPluginRecord')

  const waitTool = defineTool({
    name: 'wait',
    host: 'independent',
    deferLoading: true,
    description: 'Wait once, up to timeout_ms, for one event instead of polling: agent-idle (an agent finishes its current work), inbox (a message arrives; it is not consumed), job (a background job settles), approval (an approval resolves), question (a user question is answered), or monitor (a monitor emits an event or finishes). Default 5 minutes, range 1 second to 1 hour. A timeout is a normal result; a user steer ends the wait early. Returns {status, target, detail} plus event fields such as job_status, monitor_event/monitor_text, approval_outcome, or question_outcome. Use job_output to read a job and monitor_cancel to stop a monitor. For kind "job", pass the exact job id string as target (bash run_in_background returns it as result.jobId; job_output names the same id job_id); job_id is accepted as an alias for target. For kind "monitor", monitor_id from monitor is accepted as an alias for target. Monitor ids are one-shot: if a monitor has already closed, its terminal result is returned while retained, but it is not a job_output id; if that closing result reports a nested promoted jobId (e.g. bash-...), wait on that jobId with kind "job" or job_output instead.',
    parameters: {
      kind: {
        type: 'string',
        required: true,
        enum: [...WAIT_KINDS],
        description: 'Event to wait for: agent-idle, inbox, job, approval, question, or monitor.',
      },
      target: {
        type: 'string',
        description: 'agent-idle: agent id or name; job: exact background job id string (bash run_in_background result.jobId / job_output job_id); monitor: monitor_id; approval: optional approval id; question: optional question call id; inbox: optional text filter.',
      },
      job_id: {
        type: 'string',
        description: 'Alias for target when kind is "job" (the exact background job id string).',
      },
      monitor_id: {
        type: 'string',
        description: 'Alias for target when kind is "monitor" (the monitor id returned by monitor).',
      },
      source: {
        type: 'string',
        description: 'For inbox only: optional message source kind filter such as user or any.',
      },
      timeout_ms: {
        type: 'integer',
        description: 'Wait limit in milliseconds (1000-3600000; default 300000). Timeout returns status "timeout", not an error.',
      },
      reason: {
        type: 'string',
        description: 'Optional short reason echoed in the result.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          status: {
            type: 'string',
            required: true,
            enum: ['agent-idle', 'inbox', 'job-settled', 'approval', 'question', 'monitor', 'timeout', 'interrupted'],
            description: 'What ended the wait: the matched event kind, timeout, or interrupted by a user steer.',
          },
          target: { type: 'string', required: true, description: 'The waited target.' },
          detail: { type: 'string', required: true, description: 'One-line summary of what happened.' },
          reason: { type: 'string', description: 'Reason supplied by the caller.' },
          job_status: { type: 'string', description: 'For job waits: completed, killed, or failed.' },
          message_source: { type: 'string', description: 'For inbox waits: source kind of the message.' },
          message_summary: { type: 'string', description: 'For inbox waits: bounded message summary.' },
          message_id: { type: 'string', description: 'For inbox waits: message id.' },
          approval_outcome: { type: 'string', description: 'For approval waits: the decision or outcome.' },
          question_outcome: { type: 'string', description: 'For question waits: the recorded answer outcome.' },
          monitor_event: { type: 'string', description: 'For monitor waits: line, heartbeat, closed, cancelled, or deadline.' },
          monitor_text: { type: 'string', description: 'For monitor waits: the event text.' },
          disposed: { type: 'boolean', description: 'True when plugin unload cancelled the wait.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (exec?.agent === undefined || exec?.agent === null) {
        throw createAsyncError('wait requires a calling Agent Session', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
      }
      const aliasTarget = args?.kind === 'job' && args?.job_id !== undefined
        ? args.job_id
        : args?.kind === 'monitor' && args?.monitor_id !== undefined
          ? args.monitor_id
          : args?.target
      return await exec.waitService.wait({
        agent: exec.agent,
        kind: args?.kind,
        target: aliasTarget,
        source: args?.source,
        timeoutMs: args?.timeout_ms,
        reason: args?.reason,
        signal: exec.signal,
        rootCallId: exec.rootCallId ?? exec.callId,
      })
    },
  })

  const monitorTool = defineTool({
    name: 'monitor',
    host: 'independent',
    deferLoading: true,
    description: 'Watch real background work for up to 30 minutes (ttl_ms default and max 1800000) without blocking. Source "job" watches an existing dsh background job by job_id and reports real progress/output/settlement events; source "command" reports new lines from a real external process; source "websocket" reports messages from a ws:// or wss:// URL. Each real output line is logged and wakes this session once; real job progress/stopping heartbeats are stored in the session projection without waking the session, and job settlement sends one closed/failed notice and wake. Do not use a shell loop such as while true; echo tick; sleep as a heartbeat: watch a real job with source "job" or use wait to wait. Returns immediately with monitor_id (same as job_id), source, status, ttl_ms, expires_at, detail. At TTL expiry one deadline notice is sent and the watcher stops; stop early with monitor_cancel.',
    parameters: {
      source: {
        type: 'string',
        required: true,
        enum: ['job', 'command', 'websocket'],
        description: 'What to watch: "job" (real dsh background job), "command" (real process stdout/stderr), or "websocket" (real ws/wss messages).',
      },
      job_id: {
        type: 'string',
        description: 'For source "job": the dsh background job id from job_list, bash background output, or a monitor job_id.',
      },
      command: {
        type: 'string',
        description: 'For source "command": the real external command whose new stdout/stderr lines are reported. Not for heartbeat loops.',
      },
      url: {
        type: 'string',
        description: 'For source "websocket": ws:// or wss:// URL whose messages are reported.',
      },
      ttl_ms: {
        type: 'integer',
        description: 'Monitor lifetime in milliseconds (default and max 1800000 = 30 minutes).',
      },
      label: {
        type: 'string',
        description: 'Optional short label shown in the Jobs panel.',
      },
      description: {
        type: 'string',
        description: 'Optional longer description shown as the Jobs panel heading (dsh 0.4 JobView.description).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          monitor_id: { type: 'string', required: true, description: 'Monitor id to pass to wait kind "monitor" or monitor_cancel.' },
          job_id: { type: 'string', required: true, description: 'Native dsh job id backing this monitor (same as monitor_id).' },
          source: { type: 'string', required: true, description: 'Watch source: job, command, or websocket.' },
          status: { type: 'string', required: true, description: 'Always running when started successfully.' },
          ttl_ms: { type: 'integer', required: true, description: 'Effective lifetime in milliseconds.' },
          expires_at: { type: 'integer', required: true, description: 'Epoch ms when the monitor stops automatically.' },
          detail: { type: 'string', required: true, description: 'What is being watched and for how long.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (exec?.agent === undefined || exec?.agent === null) {
        throw createAsyncError('monitor requires a calling Agent Session', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
      }
      let source
      if (args?.source === 'job') {
        const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
        if (jobId === '') {
          throw createAsyncError('monitor source "job" requires a non-empty job_id from a real dsh background job', ASYNC_ERROR_CODES.MONITOR_INVALID)
        }
        source = { type: 'job', jobId }
      } else if (args?.source === 'command') {
        const command = typeof args.command === 'string' ? args.command.trim() : ''
        if (command === '') {
          throw createAsyncError('monitor source "command" requires a non-empty command', ASYNC_ERROR_CODES.MONITOR_INVALID)
        }
        source = { type: 'command', command }
      } else if (args?.source === 'websocket') {
        const url = typeof args.url === 'string' ? args.url.trim() : ''
        if (url === '') {
          throw createAsyncError('monitor source "websocket" requires a non-empty url', ASYNC_ERROR_CODES.MONITOR_INVALID)
        }
        source = { type: 'websocket', url }
      } else {
        throw createAsyncError('monitor source must be "job", "command", or "websocket"', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      const result = await exec.monitorsService.start({
        agent: exec.agent,
        source,
        label: args?.label,
        description: args?.description,
        ttlMs: args?.ttl_ms,
        toolCallId: typeof exec.callId === 'string' ? exec.callId : undefined,
        rootCallId: typeof exec.rootCallId === 'string' ? exec.rootCallId : undefined,
      })
      return {
        monitor_id: result.monitor_id,
        job_id: result.job_id,
        source: result.source,
        status: result.status,
        ttl_ms: result.ttl_ms,
        expires_at: result.expires_at,
        detail: result.detail,
      }
    },
  })

  const monitorCancelTool = defineTool({
    name: 'monitor_cancel',
    host: 'independent',
    deferLoading: true,
    description: 'Stop one running monitor owned by this session by monitor_id. Clears its deadline, stops its process/socket or job subscription, and logs one cancelled event. Monitors owned by another session are not stopped.',
    parameters: {
      monitor_id: {
        type: 'string',
        required: true,
        description: 'The monitor_id returned by monitor (same as its job_id).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          monitor_id: { type: 'string', required: true },
          cancelled: { type: 'boolean', required: true },
          status: { type: 'string', required: true },
          detail: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (exec?.agent === undefined || exec?.agent === null) {
        throw createAsyncError('monitor_cancel requires a calling Agent Session', ASYNC_ERROR_CODES.CAPABILITY_UNAVAILABLE)
      }
      const monitorId = typeof args?.monitor_id === 'string' ? args.monitor_id.trim() : ''
      if (monitorId === '') {
        throw createAsyncError('monitor_cancel requires a non-empty monitor_id', ASYNC_ERROR_CODES.MONITOR_INVALID)
      }
      return await exec.monitorsService.cancel(monitorId, {
        agentId: String(exec.agent.id),
        reason: 'cancelled by monitor_cancel',
      })
    },
  })

  async function apply(ctx, config = {}) {
    const cfg = normalizeConfig(config)
    const projections = ctx.get('sessionProjections')
    if (projections === undefined || projections === null || typeof projections.register !== 'function') {
      throw new Error('dsh-plugin-async requires the sessionProjections service')
    }
    const projectionHandle = await projections.register(createAsyncProjectionDefinition())
    const lifetime = new AbortController()
    const probe = (record) => writeProbe(cfg.probeFile, record)
    const waitService = new WaitService({ ctx, cfg, lifetime: lifetime.signal, probe })
    const wakeService = new WakeService({
      ctx,
      cfg,
      lifetime: lifetime.signal,
      probe,
      appendRecord: (session, type, data) => appendPluginRecord(session, type, data),
      createUserMessage,
    })
    const monitorsService = new Monitors({
      ctx,
      cfg,
      lifetime: lifetime.signal,
      probe,
      wake: wakeService,
      appendRecord: (session, type, data) => appendPluginRecord(session, type, data),
      readProjection: (session) => {
        try {
          return projectionHandle.stateOf(session)
        } catch {
          return undefined
        }
      },
    })
    const asyncService = new AsyncService({ wait: waitService, monitors: monitorsService, wake: wakeService, projectionHandle })
    let disposed = false
    probe({
      event: 'apply',
      enabled: cfg.enabled,
      waitDefaultTimeoutMs: cfg.waitDefaultTimeoutMs,
      waitMinTimeoutMs: cfg.waitMinTimeoutMs,
      waitMaxTimeoutMs: cfg.waitMaxTimeoutMs,
      monitorDefaultTtlMs: cfg.monitorDefaultTtlMs,
      monitorMaxTtlMs: cfg.monitorMaxTtlMs,
      wakeMaxConsecutiveWakes: cfg.wakeMaxConsecutiveWakes,
      wakeDedupeWindowMs: cfg.wakeDedupeWindowMs,
      wakeBackoffMs: cfg.wakeBackoffMs,
    })
    ctx.effect(function* () {
      yield ctx.provide('asyncRuntime', asyncService)
      yield ctx.provide('waitRuntime', waitService)
      yield ctx.provide('monitorRuntime', monitorsService)
      yield ctx.provide('wakeRuntime', wakeService)
      if (cfg.enabled) {
        const tools = ctx.get('tools')
        if (tools === undefined || tools === null || typeof tools.register !== 'function') {
          throw new Error('dsh-plugin-async requires the tools service')
        }
        const bindExec = (exec) => ({
          ...exec,
          waitService,
          monitorsService,
          wakeService,
        })
        const waitDefinition = {
          ...waitTool,
          execute: async (args, exec) => waitTool.execute(args, bindExec(exec)),
        }
        const monitorDefinition = {
          ...monitorTool,
          execute: async (args, exec) => monitorTool.execute(args, bindExec(exec)),
        }
        const cancelDefinition = {
          ...monitorCancelTool,
          execute: async (args, exec) => monitorCancelTool.execute(args, bindExec(exec)),
        }
        yield tools.register(waitDefinition)
        yield tools.register(monitorDefinition)
        yield tools.register(cancelDefinition)
        yield ctx.on('agent/inbox/claimed', (payload) => {
          try {
            wakeService.onUserClaim(payload?.agent, payload?.message)
          } catch (error) {
            probe({ event: 'wake-claim-error', reason: errorMessage(error) })
          }
        })
        yield ctx.on('agent/turn-stopping', async (payload) => {
          try {
            await wakeService.onTurnStopping(payload)
          } catch (error) {
            probe({ event: 'turn-meta-error', reason: errorMessage(error) })
          }
        })
        yield ctx.on('agent/disposed', (payload) => {
          const id = payload?.agent?.id
          try {
            wakeService.onAgentDisposed(payload?.agent)
            if (id !== undefined && id !== null) {
              waitService.cancelWaitersFor(String(id), 'Agent')
              monitorsService.cancelByOwner(String(id), 'agent-disposed')
            }
          } catch (error) {
            probe({ event: 'agent-dispose-cascade-error', reason: errorMessage(error) })
          }
        })
        yield ctx.on('session/disposed', (session) => {
          const id = session?.id
          try {
            if (id !== undefined && id !== null) {
              waitService.cancelWaitersFor(String(id), 'Session')
              monitorsService.cancelByOwner(String(id), 'session-disposed')
            }
          } catch (error) {
            probe({ event: 'session-dispose-cascade-error', reason: errorMessage(error) })
          }
        })
      }
      yield () => {
        if (disposed) return undefined
        disposed = true
        const before = {
          wait: waitService.stats(),
          monitors: monitorsService.stats(),
          wake: wakeService.stats(),
        }
        lifetime.abort(createAsyncError('dsh-plugin-async unloaded', ASYNC_ERROR_CODES.WAIT_CANCELLED))
        waitService.dispose()
        return (async () => {
          let monitorsAfter = monitorsService.stats()
          try {
            monitorsAfter = await monitorsService.dispose()
          } catch (error) {
            probe({ event: 'dispose-error', stage: 'monitors', reason: errorMessage(error) })
          }
          wakeService.dispose()
          try {
            await projectionHandle.dispose?.()
          } catch (error) {
            probe({ event: 'dispose-error', stage: 'projection', reason: errorMessage(error) })
          }
          const after = {
            wait: waitService.stats(),
            monitors: monitorsService.stats(),
            wake: wakeService.stats(),
          }
          probe({ event: 'dispose', before, after, monitorsAfter })
        })()
      }
    }, 'dsh-plugin-async reversible effects')
  }

  return {
    name: PLUGIN_NAME,
    inject: ['tools', 'sessionProjections'],
    apply,
    normalizeConfig,
  }
}

export { WAIT_KINDS }
