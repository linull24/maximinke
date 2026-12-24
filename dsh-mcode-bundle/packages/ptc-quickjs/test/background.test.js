import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_AUTO_BACKGROUND_MS,
  DEFAULT_AUTO_BACKGROUND_MONITOR_TTL_MS,
  MAX_AUTO_BACKGROUND_MONITOR_TTL_MS,
  PTC_BACKGROUND_JOB_KIND,
  PtcBackgroundManager,
  formatBackgroundHandleText,
  normalizeBackgroundConfig,
} from '../src/background.js'

const here = dirname(fileURLToPath(import.meta.url))

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

class FakeMonitors {
  constructor() {
    this.calls = []
    this.tasks = new Map()
    this.cancels = []
    this.nextId = 1
    this.failStart = false
  }
  async startTask(options) {
    if (this.failStart) throw new Error('monitor unavailable')
    const id = 'monitor-' + String(this.nextId++).padStart(16, '0')
    this.calls.push(options)
    this.tasks.set(id, options.task)
    if (!this.runs) this.runs = new Map()
    const job = { id, append() {}, updateProgress() {} }
    this.runs.set(id, Promise.resolve().then(() => options.task.run({ job })))
    return {
      monitor_id: id,
      job_id: id,
      source: options.sourceType,
      status: 'running',
      ttl_ms: options.ttlMs ?? 1800000,
      expires_at: Date.now() + (options.ttlMs ?? 1800000),
      detail: 'started ' + id,
    }
  }
  async cancel(id, options = {}) {
    this.cancels.push({ id, ...options })
    const task = this.tasks.get(id)
    if (typeof task?.cancel === 'function') task.cancel(options.reason)
    return { monitor_id: id, cancelled: true, status: 'cancelled', detail: 'cancelled' }
  }
}

class FakeJobs {
  constructor() {
    this.started = []
    this.kills = []
    this.removed = []
    this.records = new Map()
    this.nextId = 1
  }
  start(spec) {
    const id = spec.kind + '-' + String(this.nextId++).padStart(16, '0')
    this.started.push({ id, spec })
    const handle = { id, append() {}, updateProgress() {} }
    const hooks = spec.run(handle)
    const record = { id, spec, hooks, status: 'running', doneOutcome: undefined }
    record.settled = Promise.resolve(hooks.done).then((outcome) => {
      record.status = outcome?.status ?? 'completed'
      record.doneOutcome = outcome
      return outcome
    })
    this.records.set(id, record)
    return id
  }
  kill(id, caller, reason) {
    this.kills.push({ id, caller, reason })
    const record = this.records.get(id)
    record?.hooks?.cancel?.(reason)
    return 'requested'
  }
  get(id, caller) {
    const record = this.records.get(id)
    if (record === undefined) throw new Error('unknown job ' + id)
    return { id, status: record.status, kind: record.spec.kind, label: record.spec.label }
  }
  remove(id, caller) {
    this.removed.push({ id, caller })
    this.records.delete(id)
  }
  wait(id, timeoutMs, caller) {
    const record = this.records.get(id)
    if (record === undefined) throw new Error('unknown job ' + id)
    return record.settled
  }
}

function createCtx(services = {}) {
  return { get(name) { return services[name] } }
}

function makeInput(overrides = {}) {
  const completion = deferred()
  const state = {
    finalized: [],
    cleaned: 0,
    started: [],
    cancels: [],
    controller: new AbortController(),
  }
  const input = {
    completion: completion.promise,
    agent: { id: 'session-a', session: { id: 'session-a' } },
    session: { id: 'session-a' },
    sessionId: 'session-a',
    controller: state.controller,
    callId: 'call-1',
    rootCallId: 'call-1',
    label: 'run_code: slow program',
    sourceType: 'ptc',
    outputLimitBytes: 4096,
    finalize: async (raw, info) => {
      state.finalized.push({ raw, info })
      return raw?.sandbox?.ok
        ? { status: 'completed', detail: 'background run_code completed', text: 'run_code background result:\n' + raw.sandbox.text, result: raw.sandbox.text }
        : { status: 'failed', detail: 'failed', text: 'failed', result: 'failed' }
    },
    cleanup: () => { state.cleaned += 1 },
    cancel: (reason) => {
      state.cancels.push(reason)
      state.controller.abort(new Error(reason))
    },
    onStarted: (handle) => { state.started.push(handle) },
    ...overrides,
  }
  return { input, completion, state }
}

test('auto-background config defaults to 5 minutes, validates disable/TTL, and rejects illegal values', () => {
  assert.equal(DEFAULT_AUTO_BACKGROUND_MS, 300000)
  assert.equal(DEFAULT_AUTO_BACKGROUND_MONITOR_TTL_MS, 0)
  assert.equal(MAX_AUTO_BACKGROUND_MONITOR_TTL_MS, 1800000)
  assert.deepEqual(normalizeBackgroundConfig({}), {
    autoBackgroundAfterMs: 300000,
    autoBackgroundMonitorTtlMs: 0,
  })
  assert.deepEqual(normalizeBackgroundConfig({ autoBackgroundAfterMs: 120000, autoBackgroundMonitorTtlMs: 600000 }), {
    autoBackgroundAfterMs: 120000,
    autoBackgroundMonitorTtlMs: 600000,
  })
  assert.equal(normalizeBackgroundConfig({ autoBackgroundAfterMs: 0 }).autoBackgroundAfterMs, 0)
  assert.equal(normalizeBackgroundConfig({ autoBackgroundAfterMs: null }).autoBackgroundAfterMs, 300000)
  assert.equal(normalizeBackgroundConfig({ autoBackgroundMonitorTtlMs: 0 }).autoBackgroundMonitorTtlMs, 0)
  for (const bad of [-1, 1.5, NaN, Infinity, '300000', true]) {
    assert.throws(() => normalizeBackgroundConfig({ autoBackgroundAfterMs: bad }), /autoBackgroundAfterMs must be 0 \(disabled\) or a positive safe integer/)
  }
  for (const bad of [-5, 1.5, NaN, '10', 1800001]) {
    assert.throws(() => normalizeBackgroundConfig({ autoBackgroundMonitorTtlMs: bad }), /autoBackgroundMonitorTtlMs must be 0/)
  }
})

test('background handle text names the monitor/job, how to check later, how to cancel, and fallback degradation', () => {
  const monitorText = formatBackgroundHandleText({
    mode: 'monitor',
    monitor_id: 'monitor-abc',
    job_id: 'monitor-abc',
    ttl_ms: 1800000,
    expires_at: 123456,
  }, 300000)
  assert.match(monitorText, /did not finish within 300000 ms and was moved to background monitor monitor-abc/)
  assert.match(monitorText, /current Turn is free to continue/)
  assert.match(monitorText, /wait kind "monitor" target "monitor-abc"/)
  assert.match(monitorText, /monitor_cancel monitor_id "monitor-abc"/)
  assert.match(monitorText, /job_kill job_id "monitor-abc"/)
  assert.match(monitorText, /delivered once to this session/)
  assert.match(monitorText, /Monitor ids are one-shot/)
  assert.match(monitorText, /wait kind "job"/)
  assert.match(monitorText, /promoted jobId/)

  const jobsText = formatBackgroundHandleText({
    mode: 'jobs',
    monitor_id: 'ptc-background-xyz',
    job_id: 'ptc-background-xyz',
  }, 300000)
  assert.match(jobsText, /Step 5A async layer is not mounted: degraded to native dsh jobs fallback/)
  assert.match(jobsText, /job_output job_id "ptc-background-xyz"/)
  assert.match(jobsText, /job_kill job_id "ptc-background-xyz"/)
})

test('deadline detaches to 5A monitor once, keeps handle immediate, and finalizes the task once', async () => {
  const monitors = new FakeMonitors()
  const probe = []
  const manager = new PtcBackgroundManager({
    ctx: createCtx({ monitorRuntime: monitors }),
    cfg: { autoBackgroundAfterMs: 25 },
    probe: (record) => probe.push(record),
  })
  const { input, completion, state } = makeInput()
  const pending = manager.awaitWithDeadline(input)
  const raced = await pending
  assert.equal(raced.backgrounded, true)
  assert.equal(raced.handle.mode, 'monitor')
  assert.match(raced.handle.monitor_id, /^monitor-/)
  assert.equal(state.started.length, 1)
  assert.equal(monitors.calls.length, 1)
  assert.equal(monitors.calls[0].deliverCancel, true)
  assert.equal(monitors.calls[0].sourceType, 'ptc')
  assert.equal(monitors.calls[0].agent.id, 'session-a')
  assert.equal(monitors.calls[0].toolCallId, 'call-1')
  assert.equal(monitors.calls[0].ttlMs, undefined, 'omitted TTL uses the 5A monitor default 30 minutes')
  assert.equal(state.cleaned, 0, 'background run is still alive after the call returns')
  assert.equal(manager.stats().backgrounds, 1)
  assert.equal(manager.stats().timers, 0, 'one-shot deadline timer cleared once fired')
  assert.ok(probe.some((record) => record.event === 'auto-background-started' && record.adapter === 'monitor'))

  completion.resolve({ kind: 'sandbox', sandbox: { ok: true, text: 'slow result body', logs: ['slow log'], storedKeys: [], toolCalls: 1, elapsedMs: 40, wallMs: 60 } })
  const outcome = await monitors.runs.get(raced.handle.monitor_id)
  assert.equal(outcome.status, 'completed')
  assert.equal(outcome.text.includes('slow result body'), true)
  assert.equal(state.finalized.length, 1)
  assert.equal(state.finalized[0].info.mode, 'monitor')
  assert.equal(state.cleaned, 1, 'cleanup runs exactly once after background completion')
  assert.equal(manager.stats().backgrounds, 0)
})

test('5A monitor is optional: start failure or absence falls back to native ctx.jobs and explicit degradation', async () => {
  {
    const monitors = new FakeMonitors()
    monitors.failStart = true
    const jobs = new FakeJobs()
    const probe = []
    const manager = new PtcBackgroundManager({
      ctx: createCtx({ monitorRuntime: monitors, jobs }),
      cfg: { autoBackgroundAfterMs: 20 },
      probe: (record) => probe.push(record),
    })
    const { input, completion, state } = makeInput()
    const raced = await manager.awaitWithDeadline(input)
    assert.equal(raced.backgrounded, true)
    assert.equal(raced.handle.mode, 'jobs')
    assert.equal(jobs.started.length, 1)
    assert.equal(jobs.started[0].spec.kind, PTC_BACKGROUND_JOB_KIND)
    assert.equal(jobs.started[0].spec.owner, 'session-a')
    assert.equal(jobs.started[0].spec.toolCall.callId, 'call-1')
    assert.ok(probe.some((record) => record.event === 'auto-background-monitor-failed'))
    assert.ok(probe.some((record) => record.event === 'auto-background-started' && record.degraded === 'step-5a-absent'))

    completion.resolve({ kind: 'sandbox', sandbox: { ok: true, text: 'jobs fallback result', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 20, wallMs: 30 } })
    const record = jobs.records.get(raced.handle.job_id)
    assert.ok(record)
    const outcome = await record.settled
    assert.equal(outcome.status, 'completed')
    assert.equal(outcome.result, 'jobs fallback result')
    assert.equal(state.cleaned, 1)
    assert.equal(manager.stats().backgrounds, 0)
  }
  {
    const jobs = new FakeJobs()
    const manager = new PtcBackgroundManager({
      ctx: createCtx({ jobs }),
      cfg: { autoBackgroundAfterMs: 15 },
    })
    const { input, completion } = makeInput()
    const raced = await manager.awaitWithDeadline(input)
    assert.equal(raced.backgrounded, true)
    assert.equal(raced.handle.mode, 'jobs')
    assert.equal(jobs.started[0].spec.kind, PTC_BACKGROUND_JOB_KIND)
    completion.resolve({ kind: 'sandbox', sandbox: { ok: false, text: '', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 1, wallMs: 1 } })
    const outcome = await jobs.records.get(raced.handle.job_id).settled
    assert.equal(outcome.status, 'failed')
  }
})

test('completion settling just after the deadline within the short grace returns inline without creating a monitor', async () => {
  const monitors = new FakeMonitors()
  const manager = new PtcBackgroundManager({
    config: undefined,
    ctx: createCtx({ monitorRuntime: monitors }),
    cfg: { autoBackgroundAfterMs: 25 },
  })
  const { input, completion, state } = makeInput()
  const pending = manager.awaitWithDeadline(input)
  setTimeout(() => {
    completion.resolve({ kind: 'sandbox', sandbox: { ok: true, text: 'late inherited result', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 30, wallMs: 40 } })
  }, 55)
  const result = await pending
  assert.equal(result.backgrounded, false)
  assert.equal(result.raw.sandbox.text, 'late inherited result')
  assert.equal(monitors.calls.length, 0)
  assert.equal(state.cleaned, 0)
  assert.equal(manager.stats().backgrounds, 0)
  assert.equal(manager.stats().timers, 0)
})

test('no 5A and no jobs keeps original blocking behavior with a capability probe', async () => {
  const probe = []
  const manager = new PtcBackgroundManager({
    ctx: createCtx({}),
    cfg: { autoBackgroundAfterMs: 15 },
    probe: (record) => probe.push(record),
  })
  const { input, completion, state } = makeInput()
  const pending = manager.awaitWithDeadline(input)
  await new Promise((resolve) => setTimeout(resolve, 40))
  completion.resolve({ kind: 'sandbox', sandbox: { ok: true, text: 'blocked result', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 5, wallMs: 50 } })
  const result = await pending
  assert.equal(result.backgrounded, false)
  assert.equal(result.raw.sandbox.text, 'blocked result')
  assert.equal(state.finalized.length, 0)
  assert.equal(state.cleaned, 0)
  assert.ok(probe.some((record) => record.event === 'auto-background-unavailable' && record.hasMonitors === false && record.hasJobs === false))
  assert.equal(manager.stats().timers, 0)
})

test('autoBackgroundAfterMs=0 disables detach and keeps the run in the current Turn', async () => {
  const monitors = new FakeMonitors()
  const manager = new PtcBackgroundManager({
    ctx: createCtx({ monitorRuntime: monitors }),
    cfg: { autoBackgroundAfterMs: 0 },
  })
  const { input, completion, state } = makeInput()
  const pending = manager.awaitWithDeadline(input)
  await new Promise((resolve) => setTimeout(resolve, 20))
  completion.resolve({ kind: 'sandbox', sandbox: { ok: true, text: 'inline result', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 1, wallMs: 21 } })
  const result = await pending
  assert.equal(result.backgrounded, false)
  assert.equal(result.raw.sandbox.text, 'inline result')
  assert.equal(monitors.calls.length, 0)
  assert.equal(state.cleaned, 0)
  assert.equal(manager.stats().timers, 0)
})

test('cancel, session cascade, and unload clean background records and timers without duplicates', async () => {
  const monitors = new FakeMonitors()
  const jobs = new FakeJobs()
  const manager = new PtcBackgroundManager({
    ctx: createCtx({ monitorRuntime: monitors, jobs }),
    cfg: { autoBackgroundAfterMs: 15 },
  })
  const one = makeInput()
  const two = makeInput({ sessionId: 'session-b', agent: { id: 'session-b', session: { id: 'session-b' } }, session: { id: 'session-b' } })
  const r1 = await manager.awaitWithDeadline(one.input)
  const r2 = await manager.awaitWithDeadline(two.input)
  assert.equal(r1.backgrounded, true)
  assert.equal(r2.backgrounded, true)
  assert.equal(manager.stats().backgrounds, 2)

  await manager.cancelByHandle(r1.handle, 'user cancelled', { notify: true })
  assert.equal(monitors.cancels.length, 1)
  assert.equal(monitors.cancels[0].cancelSource, 'cancel')
  assert.equal(monitors.cancels[0].agentId, 'session-a')
  assert.equal(monitors.cancels[0].reason, 'user cancelled')
  assert.deepEqual(one.state.cancels, ['user cancelled'])

  await manager.cancelForSession('session-b', 'session disposed')
  assert.equal(monitors.cancels.length, 2)
  assert.equal(monitors.cancels[1].cancelSource, 'dispose')
  assert.equal(monitors.cancels[1].agentId, 'session-b')
  assert.equal(monitors.cancels[1].reason, 'session disposed')

  one.completion.resolve({ kind: 'sandbox', sandbox: { ok: false, text: '', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 1, wallMs: 20 } })
  two.completion.resolve({ kind: 'sandbox', sandbox: { ok: false, text: '', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 1, wallMs: 20 } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
  const after = await manager.dispose('plugin unloaded')
  assert.equal(after.backgrounds, 0)
  assert.equal(after.timers, 0)
  assert.equal(after.disposed, true)

  // Fallback jobs adapter: dispose kills and removes settled job records.
  const manager2 = new PtcBackgroundManager({
    ctx: createCtx({ jobs }),
    cfg: { autoBackgroundAfterMs: 15 },
  })
  const three = makeInput()
  const r3 = await manager2.awaitWithDeadline(three.input)
  assert.equal(r3.backgrounded, true)
  const disposing = manager2.dispose('plugin unloaded')
  three.completion.resolve({ kind: 'sandbox', sandbox: { ok: false, text: '', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 1, wallMs: 20 } })
  const after2 = await disposing
  assert.equal(after2.backgrounds, 0)
  assert.equal(jobs.kills.length, 1)
  assert.equal(jobs.kills[0].id, r3.handle.job_id)
  assert.equal(jobs.removed.length, 1)
  assert.equal(jobs.records.size, 0)
})

test('background failure finalizes once with failed status and configured monitor TTL is forwarded', async () => {
  const monitors = new FakeMonitors()
  const manager = new PtcBackgroundManager({
    ctx: createCtx({ monitorRuntime: monitors }),
    cfg: { autoBackgroundAfterMs: 15, autoBackgroundMonitorTtlMs: 600000 },
  })
  const { input, completion, state } = makeInput()
  const raced = await manager.awaitWithDeadline(input)
  assert.equal(raced.backgrounded, true)
  assert.equal(monitors.calls[0].ttlMs, 600000, 'configured background monitor TTL is forwarded to Step 5A')
  assert.equal(raced.handle.ttl_ms, 600000)
  completion.resolve({ kind: 'sandbox', sandbox: { ok: false, text: 'boom failure output', logs: [], storedKeys: [], toolCalls: 0, elapsedMs: 20, wallMs: 30 } })
  const outcome = await monitors.runs.get(raced.handle.monitor_id)
  assert.equal(outcome.status, 'failed')
  assert.equal(state.finalized.length, 1, 'background failure finalizes exactly once')
  assert.equal(state.finalized[0].info.mode, 'monitor')
  assert.equal(state.cleaned, 1, 'cleanup runs once after background failure')
  assert.equal(manager.stats().backgrounds, 0)
})

test('background production code contains no polling timers or state loops', () => {
  const background = readFileSync(resolve(here, '../src/background.js'), 'utf8')
  const index = readFileSync(resolve(here, '../index.js'), 'utf8')
  const monitors = readFileSync(resolve(here, '../../async/src/monitors.js'), 'utf8')
  for (const [name, source] of [['background.js', background], ['index.js', index], ['monitors.js', monitors]]) {
    assert.equal(/setInterval\s*\(/.test(source), false, name + ' must not use setInterval')
  }
  assert.equal(/while\s*\(/.test(background), false, 'background.js must not contain polling loops')
  assert.equal(/for\s*\(\s*;\s*;/.test(background), false, 'background.js must not contain an infinite for loop')
  const backgroundTimers = (background.match(/setTimeout\s*\(/g) ?? []).length
  assert.equal(backgroundTimers, 3, 'background.js uses only the one-shot deadline timer, one-shot settle-grace timer and one-shot dispose guard')
  assert.equal((index.match(/setTimeout\s*\(/g) ?? []).length, 0, 'index.js adds no timers of its own')
})
