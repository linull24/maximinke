import test from 'node:test'
import assert from 'node:assert/strict'
import { Monitors } from '../src/monitors.js'
import { WakeService } from '../src/wake.js'
import {
  createAsyncProjectionDefinition,
  MONITOR_EVENT_RECORD,
  WAKE_RECORD,
} from '../src/projection.js'
import { createFakeAgent, createFakeCtx, createFakeSession, FakeAgents, FakeJobs } from './helpers.js'

function foldProjection(session) {
  const def = createAsyncProjectionDefinition()
  let state = def.init({ id: session.id }, 0)
  for (const event of session.snapshotEvents()) state = def.apply(state, event)
  return state
}

function setupMonitors(options = {}) {
  const agent = options.agent ?? createFakeAgent({ id: options.agentId ?? 'a', status: options.status ?? 'running' })
  const agents = options.noAgents === true ? undefined : new FakeAgents([agent])
  const jobs = options.noJobs === true ? undefined : (options.jobs ?? new FakeJobs())
  const services = {}
  if (agents !== undefined) services.agents = agents
  if (jobs !== undefined) services.jobs = jobs
  if (options.spillStore !== undefined) services.spillStore = options.spillStore
  const ctx = createFakeCtx(services)
  const lifetime = new AbortController()
  const probe = []
  const probeListeners = new Set()
  const emitProbe = (record) => {
    probe.push(record)
    for (const listener of [...probeListeners]) listener(record)
  }
  const waitEvent = (predicate) => {
    const seen = probe.find(predicate)
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise((resolve) => {
      const listener = (record) => {
        if (!predicate(record)) return
        probeListeners.delete(listener)
        resolve(record)
      }
      probeListeners.add(listener)
    })
  }
  const records = []
  const callLog = []
  let messageCounter = 0
  const appendRecord = (session, type, data) => {
    const event = { type, seq: session.events.length, time: Date.now(), data, ignorable: true }
    session.events.push(event)
    records.push({ sessionId: session.id, type, data, seq: event.seq })
    callLog.push({ kind: 'record', recordType: type, data })
    return event.seq
  }
  const createUserMessage = (input) => ({
    id: 'msg-' + String(++messageCounter),
    role: 'user',
    content: input.content,
    source: input.source,
  })
  const wrapDelivery = (name) => {
    const original = agent[name].bind(agent)
    agent[name] = (message) => {
      callLog.push({ kind: 'deliver', delivery: name, message, sessionId: agent.id })
      original(message)
    }
  }
  wrapDelivery('followup')
  wrapDelivery('inject')
  wrapDelivery('steer')
  const wake = options.wake ?? new WakeService({
    ctx,
    cfg: options.wakeCfg ?? { wakeMaxConsecutiveWakes: 10 },
    lifetime: lifetime.signal,
    probe: emitProbe,
    appendRecord,
    createUserMessage,
  })
  const cfg = {
    monitorDefaultTtlMs: options.defaultTtlMs ?? 1800000,
    monitorMaxTtlMs: options.maxTtlMs ?? 1800000,
    monitorEventMaxBytes: options.eventMaxBytes ?? 2048,
  }
  const monitors = new Monitors({
    ctx,
    cfg,
    lifetime: lifetime.signal,
    probe: emitProbe,
    wake,
    appendRecord,
    readProjection: foldProjection,
    webSocketFactory: options.webSocketFactory,
    childProcessFactory: options.childProcessFactory,
  })
  return { ctx, agent, agents, jobs, lifetime, probe, records, callLog, wake, monitors, waitEvent }
}

function createFakeProcessFactory(script) {
  const spawned = []
  const makeStream = () => {
    const handlers = new Map()
    return {
      setEncoding() {},
      on(name, fn) {
        const list = handlers.get(name) ?? []
        list.push(fn)
        handlers.set(name, list)
      },
      emit(name, ...args) {
        for (const fn of handlers.get(name) ?? []) fn(...args)
      },
    }
  }
  const factory = (command, options) => {
    const handlers = new Map()
    const child = {
      command,
      options,
      stdout: makeStream(),
      stderr: makeStream(),
      killed: undefined,
      on(name, fn) {
        const list = handlers.get(name) ?? []
        list.push(fn)
        handlers.set(name, list)
      },
      emit(name, ...args) {
        for (const fn of handlers.get(name) ?? []) fn(...args)
      },
      kill(signal) {
        child.killed = signal
        Promise.resolve().then(() => child.emit('close', null, signal ?? 'SIGTERM'))
      },
    }
    spawned.push(child)
    setTimeout(() => script(child, command), 0)
    return child
  }
  return { factory, spawned }
}

function startFakeRunningJob(setup, label = 'real background job') {
  setup.jobs.attachController('test')
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const jobId = setup.jobs.start({
    kind: 'bash',
    label,
    owner: setup.agent.id,
    run: () => ({ cancel: () => {}, done }),
  })
  return {
    jobId,
    view(overrides = {}) {
      return { ...setup.jobs.view(setup.jobs.records.get(jobId)), ...overrides }
    },
    progress(text) {
      setup.jobs.emit({ type: 'progress', job: this.view({ progress: text }) })
    },
    settle(status = 'completed', detail) {
      resolveDone({ status, ...(detail === undefined ? {} : { detail }) })
    },
  }
}

test('command monitor emits ordered line events, logs before delivery, and projection matches', async () => {
  const process = createFakeProcessFactory((child) => {
    child.stdout.emit('data', 'alpha\nbeta\n')
    child.emit('close', 0, null)
  })
  const setup = setupMonitors({ childProcessFactory: process.factory })
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'command', command: 'fake-observed-process' },
    ttlMs: 3000,
  })
  assert.match(started.monitor_id, /^monitor-/)
  assert.equal(started.job_id, started.monitor_id)
  assert.equal(started.status, 'running')
  assert.equal(started.ttl_ms, 3000)
  assert.equal(setup.monitors.stats().monitors, 1)
  assert.equal(setup.monitors.stats().childProcesses, 1)
  assert.equal(setup.monitors.stats().timers, 1)

  const finalized = await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(finalized.monitors, 0)

  const monitorEvents = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD)
  const lines = monitorEvents.filter((record) => record.data.eventKind === 'line')
  assert.deepEqual(lines.map((record) => record.data.text), ['alpha', 'beta'])
  assert.deepEqual(lines.map((record) => record.data.lineIndex), [1, 2])
  assert.ok(lines.every((record) => record.data.channel === 'stdout'))
  const closed = monitorEvents.filter((record) => record.data.eventKind === 'closed')
  assert.equal(closed.length, 1)
  assert.match(closed[0].data.text, /closed: completed/)
  assert.equal(monitorEvents.some((record) => record.data.eventKind === 'deadline'), false)
  assert.equal(monitorEvents.some((record) => record.data.eventKind === 'cancelled'), false)

  const wakeRecords = setup.records.filter((record) => record.type === WAKE_RECORD)
  assert.equal(wakeRecords.length, 3, 'two line wakes plus one closed wake')
  assert.ok(wakeRecords.every((record) => record.data.reason === 'monitor' && record.data.sourceKind === 'monitor'))
  assert.ok(wakeRecords.every((record) => record.data.outcome === 'inject'), 'busy agent receives inject')
  assert.equal(setup.agent.deliveries.length, 3)
  assert.ok(setup.agent.deliveries.every((entry) => entry.kind === 'inject'))
  assert.ok(setup.agent.deliveries.every((entry) => entry.message.source.kind === 'wake'))
  assert.match(setup.agent.deliveries[0].message.content[0].text, /monitor .* line 1: alpha/)
  assert.match(setup.agent.deliveries[1].message.content[0].text, /monitor .* line 2: beta/)

  for (const line of lines) {
    const sourceIndex = setup.callLog.findIndex((entry) => entry.kind === 'record' && entry.recordType === MONITOR_EVENT_RECORD && entry.data.text === line.data.text)
    const wakeIndex = setup.callLog.findIndex((entry) => entry.kind === 'record' && entry.recordType === WAKE_RECORD && entry.data.sourceEventSeq === line.seq)
    const deliverIndex = setup.callLog.findIndex((entry) => entry.kind === 'deliver' && entry.message.content[0].text.includes(line.data.text))
    assert.ok(sourceIndex >= 0, 'line event SessionEvent exists')
    assert.ok(wakeIndex > sourceIndex, 'wake record follows the source SessionEvent')
    assert.ok(deliverIndex > wakeIndex, 'delivery follows both logged records')
  }

  const state = foldProjection(setup.agent.session)
  assert.equal(state.monitorEvents.length, monitorEvents.length)
  assert.deepEqual(state.monitorEvents.map((entry) => entry.text), monitorEvents.map((record) => record.data.text))
  assert.equal(state.monitors[started.monitor_id].lineCount, 2)
  assert.equal(state.monitors[started.monitor_id].closedCount, 1)
  assert.equal(state.wakeCount, wakeRecords.length)
  assert.equal(setup.monitors.stats().childProcesses, 0)
  assert.equal(setup.monitors.stats().timers, 0)
  const projectionProbes = setup.probe.filter((entry) => entry.event === 'monitor-event')
  assert.ok(projectionProbes.every((entry) => entry.projection !== null))
})

test('monitor deadline sends exactly one notice, stops the watcher, and never reopens', async () => {
  const setup = setupMonitors()
  const job = startFakeRunningJob(setup)
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'job', jobId: job.jobId },
    ttlMs: 80,
  })
  const finalized = await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(finalized.status, 'deadline')
  const deadlineEvents = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'deadline')
  assert.equal(deadlineEvents.length, 1)
  assert.match(deadlineEvents[0].data.text, /deadline reached after 80 ms; the watcher stopped and will not restart automatically/)
  assert.equal(setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'closed').length, 0)
  assert.equal(setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'cancelled').length, 0)
  const deadlineWakes = setup.records.filter((record) => record.type === WAKE_RECORD && record.data.dedupeKey === started.monitor_id + ':deadline')
  assert.equal(deadlineWakes.length, 1)
  assert.equal(deadlineWakes[0].data.outcome, 'inject')
  const deadlineDeliveries = setup.agent.deliveries.filter((entry) => /deadline reached/.test(entry.message.content[0].text))
  assert.equal(deadlineDeliveries.length, 1)
  assert.equal(setup.monitors.stats().monitors, 0)
  assert.equal(setup.monitors.stats().childProcesses, 0)
  assert.equal(setup.monitors.stats().timers, 0)
  assert.equal(setup.jobs.records.has(started.monitor_id), false, 'monitor runner job removed after deadline')
  const state = foldProjection(setup.agent.session)
  assert.equal(state.monitors[started.monitor_id].deadlineCount, 1)
})

test('job monitor emits event-driven heartbeats and settles from real job events without shell loops', async () => {
  const setup = setupMonitors()
  const job = startFakeRunningJob(setup)
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'job', jobId: job.jobId },
    ttlMs: 5000,
  })
  await setup.waitEvent((record) => record.event === 'monitor-event' && record.eventKind === 'heartbeat')
  const beforeHeartbeats = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'heartbeat').length
  job.progress('step 1/2')
  const progressHeartbeat = await setup.waitEvent((record) => record.event === 'monitor-event' && record.eventKind === 'heartbeat' && /progress step 1\/2/.test(record.text))
  assert.ok(progressHeartbeat)
  const heartbeatsAfterProgress = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'heartbeat').length
  assert.ok(heartbeatsAfterProgress >= beforeHeartbeats + 1)
  assert.equal(setup.agent.deliveries.some((entry) => /heartbeat|progress step 1\/2/.test(entry.message.content[0].text)), false, 'progress heartbeat is observable without waking the session')
  const foreign = await setup.monitors.cancel(started.monitor_id, { agentId: 'another-agent' })
  assert.equal(foreign.cancelled, false)
  assert.equal(foreign.status, 'foreign')
  assert.equal(setup.monitors.stats().monitors, 1)
  const unknown = await setup.monitors.cancel('monitor-nope', { agentId: setup.agent.id })
  assert.equal(unknown.cancelled, false)
  assert.equal(unknown.status, 'not-found')

  const result = await setup.monitors.cancel(started.monitor_id, { agentId: setup.agent.id })
  assert.equal(result.cancelled, true)
  assert.equal(result.status, 'cancelled')
  assert.equal(setup.monitors.stats().monitors, 0)
  assert.equal(setup.monitors.stats().childProcesses, 0)
  assert.equal(setup.monitors.stats().timers, 0)
  assert.equal(setup.jobs.records.has(started.monitor_id), false, 'monitor runner job removed after cancel')
  const cancelled = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'cancelled')
  assert.equal(cancelled.length, 1)
  assert.match(cancelled[0].data.text, /cancelled \(cancelled by monitor_cancel\)/)
  const heartbeatsAtCancel = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'heartbeat').length
  assert.equal(heartbeatsAtCancel, heartbeatsAfterProgress, 'no additional heartbeat after cancel settles')
  const cancelProbe = setup.probe.find((entry) => entry.event === 'monitor-cancel')
  assert.equal(cancelProbe.cancelled, true)
})

test('plugin unload disposes all monitors, processes, timers, waiters and jobs idempotently', async () => {
  const setup = setupMonitors()
  const job = startFakeRunningJob(setup)
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'job', jobId: job.jobId },
    ttlMs: 5000,
  })
  assert.equal(setup.monitors.stats().childProcesses, 0)
  const waiting = setup.monitors.wait(started.monitor_id, { agentId: setup.agent.id })
  const firstDispose = setup.monitors.dispose()
  const secondDispose = setup.monitors.dispose()
  assert.equal(firstDispose, secondDispose)
  const after = await firstDispose
  assert.deepEqual(after, {
    monitors: 0, childProcesses: 0, webSockets: 0, timers: 0, waiters: 0,
  })
  const waiterEvent = await waiting
  assert.equal(waiterEvent.eventKind, 'cancelled')
  assert.equal(setup.probe.filter((entry) => entry.event === 'monitors-dispose').length, 1)
  const cancelled = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'cancelled')
  assert.equal(cancelled.length, 1)
  assert.match(cancelled[0].data.text, /plugin disposed/)
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'command', command: 'echo late' }, ttlMs: 100,
  }), (error) => {
    assert.equal(error.code, 'MONITOR_UNAVAILABLE')
    return true
  })
})

test('websocket watcher turns messages into lines, closes once, and cancels without sockets left', async () => {
  class MockWebSocket {
    constructor(url) {
      this.url = url
      this.handlers = new Map()
      this.closed = null
      this.readyState = 1
      MockWebSocket.instances.push(this)
    }
    addEventListener(name, fn) {
      let set = this.handlers.get(name)
      if (set === undefined) {
        set = new Set()
        this.handlers.set(name, set)
      }
      set.add(fn)
    }
    removeEventListener(name, fn) {
      this.handlers.get(name)?.delete(fn)
    }
    emit(name, event) {
      for (const fn of [...(this.handlers.get(name) ?? [])]) fn(event)
    }
    close(code, reason) {
      this.closed = { code, reason }
      this.readyState = 3
      this.emit('close', { code, reason, wasClean: code === 1000 })
    }
  }
  MockWebSocket.instances = []
  const setup = setupMonitors({ webSocketFactory: MockWebSocket })
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'websocket', url: 'ws://127.0.0.1:9/events' },
    ttlMs: 3000,
  })
  assert.equal(setup.monitors.stats().webSockets, 1)
  const socket = MockWebSocket.instances[0]
  socket.emit('message', { data: 'ws-one\nws-two' })
  socket.emit('close', { code: 1000, wasClean: true })
  await setup.waitEvent((record) => record.event === 'monitor-finalized')
  const lines = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'line')
  assert.deepEqual(lines.map((record) => record.data.text), ['ws-one', 'ws-two'])
  assert.equal(setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'closed').length, 1)
  assert.equal(setup.monitors.stats().webSockets, 0)

  const second = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'websocket', url: 'wss://127.0.0.1:9/events' },
    ttlMs: 3000,
  })
  assert.equal(setup.monitors.stats().webSockets, 1)
  await setup.monitors.cancel(second.monitor_id, { agentId: setup.agent.id })
  assert.equal(setup.monitors.stats().webSockets, 0)
  assert.equal(setup.monitors.stats().monitors, 0)
})

test('oversized lines spill through ctx.spillStore or truncate explicitly without a store', async () => {
  const spillCalls = []
  const spillStore = {
    async saveText(request) {
      spillCalls.push(request)
      return { locator: '/virtual/spill/line.txt', bytes: Buffer.byteLength(request.content), retrievalHint: 'read this file' }
    },
  }
  const spillProcess = createFakeProcessFactory((child) => {
    child.stdout.emit('data', 'abcdefghijklmnopqrstuvwxyz\n')
    child.emit('close', 0, null)
  })
  const spilled = setupMonitors({ spillStore, eventMaxBytes: 8, childProcessFactory: spillProcess.factory })
  const started = await spilled.monitors.start({
    agent: spilled.agent,
    source: { type: 'command', command: 'fake-observed-long-process' },
    ttlMs: 3000,
  })
  await spilled.waitEvent((record) => record.event === 'monitor-finalized')
  const line = spilled.records.find((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'line')
  assert.ok(line)
  assert.equal(line.data.rawBytes, 26)
  assert.equal(line.data.spillLocator, '/virtual/spill/line.txt')
  assert.match(line.data.text, /^abcdefgh\n\[monitor output truncated: 26 bytes; full line stored at: \/virtual\/spill\/line\.txt — read this file\]/)
  assert.equal(spillCalls.length, 1)
  assert.equal(spillCalls[0].content, 'abcdefghijklmnopqrstuvwxyz')
  assert.equal(spillCalls[0].owner.sessionId, spilled.agent.id)
  assert.equal(spillCalls[0].source.toolName, 'monitor')
  const delivered = spilled.agent.deliveries.find((entry) => entry.message.content[0].text.includes('/virtual/spill/line.txt'))
  assert.ok(delivered, 'wake delivery carries the spill locator')
  assert.equal(spilled.probe.some((entry) => entry.event === 'monitor-event' && entry.spillLocator === '/virtual/spill/line.txt'), true)
  const state = foldProjection(spilled.agent.session)
  assert.equal(state.monitors[started.monitor_id].lineCount, 1)
  assert.equal(state.monitorEvents.find((entry) => entry.eventKind === 'line').spillLocator, '/virtual/spill/line.txt')

  const truncateProcess = createFakeProcessFactory((child) => {
    child.stdout.emit('data', 'abcdefghijklmnopqrstuvwxyz\n')
    child.emit('close', 0, null)
  })
  const truncated = setupMonitors({ eventMaxBytes: 8, childProcessFactory: truncateProcess.factory })
  await truncated.monitors.start({
    agent: truncated.agent,
    source: { type: 'command', command: 'fake-observed-long-process' },
    ttlMs: 3000,
  })
  await truncated.waitEvent((record) => record.event === 'monitor-finalized')
  const line2 = truncated.records.find((record) => record.type === MONITOR_EVENT_RECORD && record.data.eventKind === 'line')
  assert.equal(line2.data.spillLocator, null)
  assert.match(line2.data.text, /^abcdefgh\n\[monitor output truncated: 26 bytes\]$/)
})


test('task monitor completes once with result event, wake, projection and no job residue', async () => {
  const setup = setupMonitors()
  let resolveTask
  let taskStarted = false
  const started = await setup.monitors.startTask({
    agent: setup.agent,
    sourceType: 'ptc',
    label: 'run_code background',
    ttlMs: 3000,
    deliverCancel: true,
    task: {
      run: () => {
        taskStarted = true
        return new Promise((resolve) => { resolveTask = resolve })
      },
    },
  })
  assert.match(started.monitor_id, /^monitor-/)
  assert.equal(started.job_id, started.monitor_id)
  assert.equal(started.source, 'ptc')
  assert.equal(taskStarted, true)
  resolveTask({ status: 'completed', detail: 'ok', text: 'task result body' })
  const finalized = await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(finalized.status, 'closed')
  const events = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD)
  assert.equal(events.length, 1, 'exactly one terminal event')
  assert.equal(events[0].data.eventKind, 'closed')
  assert.equal(events[0].data.sourceType, 'ptc')
  assert.match(events[0].data.text, /closed: completed \(ok\)\ntask result body/)
  const wakes = setup.records.filter((record) => record.type === WAKE_RECORD)
  assert.equal(wakes.length, 1, 'exactly one completion wake')
  assert.equal(wakes[0].data.outcome, 'inject')
  const deliveries = setup.agent.deliveries.filter((entry) => entry.message.content[0].text.includes('task result body'))
  assert.equal(deliveries.length, 1)
  const state = foldProjection(setup.agent.session)
  assert.equal(state.monitors[started.monitor_id].closedCount, 1)
  assert.equal(state.monitorEvents.length, 1)
  assert.equal(setup.monitors.stats().monitors, 0)
  const remembered = setup.monitors.get(started.monitor_id, setup.agent.id)
  assert.equal(remembered?.status, 'closed', 'bounded terminal history keeps a recently closed monitor readable')
  const lateWait = await setup.monitors.wait(started.monitor_id, { agentId: setup.agent.id })
  assert.equal(lateWait.eventKind, 'closed')
  assert.match(lateWait.text, /task result body/)
  assert.equal(setup.monitors.get(started.monitor_id, 'another-owner'), undefined)
  assert.equal(setup.monitors.stats().monitors, 0, 'terminal history does not count as an active monitor')
  assert.equal(setup.monitors.stats().timers, 0)
  assert.equal(setup.jobs.records.size, 0)
})

test('task monitor maps failure to one closed event and wake', async () => {
  const setup = setupMonitors()
  let resolveTask
  await setup.monitors.startTask({
    agent: setup.agent,
    sourceType: 'ptc',
    label: 'run_code failing',
    ttlMs: 3000,
    task: { run: () => new Promise((resolve) => { resolveTask = resolve }) },
  })
  resolveTask({ status: 'failed', detail: 'boom', text: 'failure result text' })
  const finalized = await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(finalized.status, 'failed')
  const events = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.eventKind, 'closed')
  assert.match(events[0].data.text, /closed: failed \(boom\)\nfailure result text/)
  assert.equal(setup.records.filter((record) => record.type === WAKE_RECORD).length, 1)
  const state = foldProjection(setup.agent.session)
  assert.equal(Object.values(state.monitors)[0].closedCount, 1)
  assert.equal(setup.monitors.stats().monitors, 0)
  assert.equal(setup.jobs.records.size, 0)
})

test('task monitor TTL expiry sends one deadline notice and cancels the task without reopening', async () => {
  const setup = setupMonitors()
  let resolveTask
  let cancelReason
  const started = await setup.monitors.startTask({
    agent: setup.agent,
    sourceType: 'ptc',
    label: 'run_code deadline',
    ttlMs: 40,
    deliverCancel: true,
    task: {
      run: () => new Promise((resolve) => { resolveTask = resolve }),
      cancel: (reason) => {
        cancelReason = reason
        resolveTask({ status: 'killed', detail: reason })
      },
    },
  })
  const finalized = await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(finalized.status, 'deadline')
  assert.equal(cancelReason, 'monitor deadline reached')
  const events = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD)
  assert.equal(events.length, 1)
  assert.equal(events[0].data.eventKind, 'deadline')
  assert.equal(setup.records.filter((record) => record.type === WAKE_RECORD).length, 1)
  const state = foldProjection(setup.agent.session)
  assert.equal(state.monitors[started.monitor_id].deadlineCount, 1)
  assert.equal(state.monitors[started.monitor_id].closedCount, 0)
  assert.equal(setup.monitors.stats().monitors, 0)
  assert.equal(setup.monitors.stats().timers, 0)
  assert.equal(setup.jobs.records.size, 0)
})

test('task monitor explicit cancel notifies once; owner disposal and dispose stay silent', async () => {
  {
    const setup = setupMonitors()
    let resolveTask
    let cancelReason
    const started = await setup.monitors.startTask({
      agent: setup.agent,
      sourceType: 'ptc',
      label: 'run_code cancel',
      ttlMs: 3000,
      deliverCancel: true,
      task: {
        run: () => new Promise((resolve) => { resolveTask = resolve }),
        cancel: (reason) => {
          cancelReason = reason
          resolveTask({ status: 'killed', detail: reason })
        },
      },
    })
    const result = await setup.monitors.cancel(started.monitor_id, { agentId: setup.agent.id })
    assert.equal(result.cancelled, true)
    assert.equal(result.status, 'cancelled')
    assert.equal(cancelReason, 'cancelled by monitor_cancel')
    const events = setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD)
    assert.equal(events.length, 1)
    assert.equal(events[0].data.eventKind, 'cancelled')
    const wakes = setup.records.filter((record) => record.type === WAKE_RECORD)
    assert.equal(wakes.length, 1, 'explicit cancel delivers one cancelled notice for task monitors')
    assert.equal(setup.agent.deliveries.length, 1)
    const state = foldProjection(setup.agent.session)
    assert.equal(state.monitors[started.monitor_id].cancelledCount, 1)
    assert.equal(setup.monitors.stats().monitors, 0)
    assert.equal(setup.jobs.records.size, 0)
  }
  {
    const setup = setupMonitors()
    let resolveTask
    const started = await setup.monitors.startTask({
      agent: setup.agent,
      sourceType: 'ptc',
      label: 'run_code owner cancel',
      ttlMs: 3000,
      deliverCancel: true,
      task: {
        run: () => new Promise((resolve) => { resolveTask = resolve }),
        cancel: (reason) => { resolveTask({ status: 'killed', detail: reason }) },
      },
    })
    assert.equal(setup.monitors.cancelByOwner(setup.agent.id, 'agent-disposed'), 1)
    await setup.waitEvent((record) => record.event === 'monitor-finalized')
    assert.equal(setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD).length, 1)
    assert.equal(setup.records.filter((record) => record.type === WAKE_RECORD).length, 0, 'owner disposal stays silent')
    assert.equal(setup.monitors.stats().monitors, 0)
    assert.equal(setup.jobs.records.size, 0)
    void started
  }
  {
    const setup = setupMonitors()
    let resolveTask
    await setup.monitors.startTask({
      agent: setup.agent,
      sourceType: 'ptc',
      label: 'run_code unload',
      ttlMs: 3000,
      deliverCancel: true,
      task: {
        run: () => new Promise((resolve) => { resolveTask = resolve }),
        cancel: (reason) => { resolveTask({ status: 'killed', detail: reason }) },
      },
    })
    const after = await setup.monitors.dispose()
    assert.equal(after.monitors, 0)
    assert.equal(after.timers, 0)
    assert.equal(after.waiters, 0)
    assert.equal(setup.jobs.records.size, 0)
    assert.equal(setup.records.filter((record) => record.type === MONITOR_EVENT_RECORD).length, 1)
    assert.equal(setup.records.filter((record) => record.type === WAKE_RECORD).length, 0, 'dispose stays silent')
  }
})

test('task monitor validates task and missing services', async () => {
  const setup = setupMonitors()
  await assert.rejects(setup.monitors.startTask({ agent: setup.agent, task: null }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.startTask({ agent: setup.agent, task: { run: () => Promise.resolve({}) , cancel: 'bad' } }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.startTask({ agent: setup.agent, task: { run: () => Promise.resolve({}) }, ttlMs: 1800001 }), (error) => error.code === 'MONITOR_INVALID')
  const noJobs = setupMonitors({ noJobs: true })
  await assert.rejects(noJobs.monitors.startTask({ agent: noJobs.agent, task: { run: () => Promise.resolve({}) } }), (error) => error.code === 'CAPABILITY_UNAVAILABLE')
  const noAgents = setupMonitors({ noAgents: true })
  await assert.rejects(noAgents.monitors.startTask({ agent: setup.agent, task: { run: () => Promise.resolve({}) } }), (error) => error.code === 'CAPABILITY_UNAVAILABLE')
})

test('monitor validates sources/TTL, requires jobs/agents services, and supports next-event wait', async () => {
  const setup = setupMonitors()
  assert.equal(setup.monitors.resolveTtl(undefined), 1800000)
  assert.equal(setup.monitors.cfg.defaultTtlMs, 1800000)
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'command', command: '' }, ttlMs: 100,
  }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'websocket', url: 'http://example.test' }, ttlMs: 100,
  }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'bogus' }, ttlMs: 100,
  }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'command', command: 'echo x' }, ttlMs: 0,
  }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'command', command: 'echo x' }, ttlMs: 1800001,
  }), (error) => error.code === 'MONITOR_INVALID')
  await assert.rejects(setup.monitors.start({
    agent: setup.agent, source: { type: 'command', command: 'echo x' }, ttlMs: 1.5,
  }), (error) => error.code === 'MONITOR_INVALID')

  const noJobs = setupMonitors({ noJobs: true })
  await assert.rejects(noJobs.monitors.start({
    agent: noJobs.agent, source: { type: 'command', command: 'echo x' }, ttlMs: 100,
  }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /dsh jobs service/)
    return true
  })
  const noAgents = setupMonitors({ noAgents: true })
  await assert.rejects(noAgents.monitors.start({
    agent: setup.agent, source: { type: 'command', command: 'echo x' }, ttlMs: 100,
  }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /agents service/)
    return true
  })
  const unregistered = createFakeAgent({ id: 'unregistered', status: 'running' })
  await assert.rejects(setup.monitors.start({
    agent: unregistered, source: { type: 'command', command: 'echo x' }, ttlMs: 100,
  }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /exact live calling Agent/)
    return true
  })

  const lineFactory = createFakeProcessFactory((child) => {
    child.stdout.emit('data', 'late-line\n')
    child.emit('close', 0, null)
  })
  const lineSetup = setupMonitors({ childProcessFactory: lineFactory.factory })
  const started = await lineSetup.monitors.start({
    agent: lineSetup.agent,
    source: { type: 'command', command: 'fake-real-process' },
    ttlMs: 3000,
  })
  const waited = await lineSetup.monitors.wait(started.monitor_id, { agentId: lineSetup.agent.id })
  assert.equal(waited.eventKind, 'line')
  assert.equal(waited.text, 'late-line')
  assert.equal(lineSetup.monitors.stats().waiters, 0)
  await lineSetup.waitEvent((record) => record.event === 'monitor-finalized')
  await lineSetup.monitors.dispose()

  const abortFactory = createFakeProcessFactory(() => {})
  const abortSetup = setupMonitors({ childProcessFactory: abortFactory.factory })
  const second = await abortSetup.monitors.start({
    agent: abortSetup.agent,
    source: { type: 'command', command: 'fake-long-process' },
    ttlMs: 3000,
  })
  const controller = new AbortController()
  const pending = abortSetup.monitors.wait(second.monitor_id, { agentId: abortSetup.agent.id, signal: controller.signal })
  assert.equal(abortSetup.monitors.stats().waiters, 1)
  controller.abort()
  await assert.rejects(pending, (error) => error.code === 'WAIT_ABORTED')
  assert.equal(abortSetup.monitors.stats().waiters, 0)
  await abortSetup.monitors.dispose()
  assert.equal(abortSetup.monitors.stats().childProcesses, 0)
  await setup.monitors.dispose()
})

test('monitors emit event-driven async/changed start/settled notifications for UI consumers', async () => {
  const process = createFakeProcessFactory((child) => {
    child.stdout.emit('data', 'change-line\n')
    child.emit('close', 0, null)
  })
  const setup = setupMonitors({ childProcessFactory: process.factory })
  const changes = []
  const off = setup.ctx.on('async/changed', (event) => changes.push(event))
  const started = await setup.monitors.start({
    agent: setup.agent,
    source: { type: 'command', command: 'fake-observed-change-process' },
    ttlMs: 3000,
  })
  await setup.waitEvent((record) => record.event === 'monitor-finalized')
  assert.equal(changes.some((event) => event.service === 'monitors' && event.phase === 'start' && event.monitorId === started.monitor_id), true)
  assert.equal(changes.some((event) => event.service === 'monitors' && event.phase === 'settled' && event.monitorId === started.monitor_id), true)
  off()
  await setup.monitors.dispose()
})
