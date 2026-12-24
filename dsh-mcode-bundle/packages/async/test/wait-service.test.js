import test from 'node:test'
import assert from 'node:assert/strict'
import { WaitService } from '../src/wait-service.js'
import {
  createFakeAgent,
  createFakeCtx,
  createFakeJobView,
  createFakeSession,
  FakeAgents,
  FakeJobs,
} from './helpers.js'

function setupWait(overrides = {}) {
  const ctx = createFakeCtx(overrides.services ?? {})
  const lifetime = new AbortController()
  const probe = []
  const service = new WaitService({
    ctx,
    cfg: overrides.cfg ?? {},
    lifetime: lifetime.signal,
    probe: (record) => probe.push(record),
  })
  return { ctx, lifetime, probe, service }
}

function addFakeJob(jobs, overrides = {}) {
  const id = overrides.id ?? 'bash-job-1'
  const view = createFakeJobView({ id, status: 'running', ...overrides })
  const rec = {
    id,
    kind: view.kind,
    label: view.label,
    owner: view.owner,
    status: view.status,
    startedAt: view.startedAt,
    finishedAt: undefined,
    waiters: new Set(),
    hooks: undefined,
  }
  jobs.records.set(id, rec)
  return rec
}

test('wait refuses invalid kind, out-of-range timeout, and missing required targets', async () => {
  const agent = createFakeAgent({ id: 'a' })
  const agents = new FakeAgents([agent])
  const { service } = setupWait({ services: { agents, jobs: new FakeJobs() } })
  await assert.rejects(service.wait({ agent, kind: 'bogus' }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ agent, kind: 'job', target: 'j', timeoutMs: 999 }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ agent, kind: 'job', target: 'j', timeoutMs: 3600001 }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ agent, kind: 'job', target: 'j', timeoutMs: 1000.5 }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ agent, kind: 'job', target: '   ' }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ agent, kind: 'agent-idle' }), (error) => error.code === 'WAIT_INVALID')
  await assert.rejects(service.wait({ kind: 'inbox' }), (error) => error.code === 'CAPABILITY_UNAVAILABLE')
})

test('agent-idle returns immediately when already idle and waits on status change', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'idle' })
  const c = createFakeAgent({ id: 'c', status: 'running' })
  const agents = new FakeAgents([a, b, c])
  const { ctx, service } = setupWait({ services: { agents } })
  const immediate = await service.wait({ agent: a, kind: 'agent-idle', target: 'b', reason: 'wait for b' })
  assert.equal(immediate.status, 'agent-idle')
  assert.match(immediate.detail, /already idle/)
  assert.match(immediate.detail, /reason: wait for b/)
  assert.equal(service.stats().edges, 0)

  const pending = service.wait({ agent: a, kind: 'agent-idle', target: 'c', timeoutMs: 2000 })
  assert.equal(service.stats().edges, 1)
  assert.equal(service.stats().activeWaits, 1)
  ctx.emit('agent/status', { agent: c, status: 'idle' })
  const result = await pending
  assert.equal(result.status, 'agent-idle')
  assert.match(result.detail, /is idle/)
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeTimers, 0)

  // Disposed target ends the wait cleanly instead of hanging.
  const d = createFakeAgent({ id: 'd', status: 'running' })
  agents.add(d)
  const disposedWait = service.wait({ agent: a, kind: 'agent-idle', target: 'd', timeoutMs: 2000 })
  ctx.emit('agent/disposed', { agent: d })
  const disposed = await disposedWait
  assert.equal(disposed.status, 'agent-idle')
  assert.equal(disposed.disposed, true)
  assert.equal(service.stats().edges, 0)
})

test('agent-idle refuses self wait and A->B->A cycles', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'running' })
  const agents = new FakeAgents([a, b])
  const { ctx, service } = setupWait({ services: { agents } })
  await assert.rejects(service.wait({ agent: a, kind: 'agent-idle', target: 'a', timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, 'WAIT_SELF')
    assert.match(error.message, /its own idle state/)
    return true
  })
  const aWaitsB = service.wait({ agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 2000 })
  assert.equal(service.stats().edges, 1)
  await assert.rejects(service.wait({ agent: b, kind: 'agent-idle', target: 'a', timeoutMs: 1000 }), (error) => {
    assert.equal(error.code, 'WAIT_CYCLE')
    assert.match(error.message, /deadlock cycle/)
    return true
  })
  assert.equal(service.stats().edges, 1, 'refused cycle must not alter the existing edge')
  ctx.emit('agent/status', { agent: b, status: 'idle' })
  const result = await aWaitsB
  assert.equal(result.status, 'agent-idle')
  assert.equal(service.stats().edges, 0)
})

test('concurrent waits release only their own edge', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'running' })
  const c = createFakeAgent({ id: 'c', status: 'running' })
  const agents = new FakeAgents([a, b, c])
  const { ctx, service } = setupWait({ services: { agents } })
  const one = service.wait({ agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 2000 })
  const two = service.wait({ agent: a, kind: 'inbox', timeoutMs: 2000 })
  assert.equal(service.stats().edges, 2)
  assert.equal(service.stats().waiters, 1)
  assert.equal(service.stats().activeWaits, 2)
  ctx.emit('agent/status', { agent: b, status: 'idle' })
  await one
  assert.equal(service.stats().edges, 1)
  assert.equal(service.stats().activeWaits, 1)
  assert.equal(service.stats().activeTimers, 1)
  a.inbox.nextStep.push({ id: 'm1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
  ctx.emit('agent/inbox/inserted', { agent: a, message: a.inbox.nextStep[0] })
  const second = await two
  assert.equal(second.status, 'inbox')
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeWaits, 0)
  assert.equal(service.stats().activeTimers, 0)
  assert.equal(c.status, 'running')
})

test('timeout is a normal result and cleans up edges/timers', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'running' })
  const agents = new FakeAgents([a, b])
  const { service } = setupWait({ services: { agents }, cfg: { waitMinTimeoutMs: 1 } })
  const result = await service.wait({ agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 25, reason: 'short' })
  assert.equal(result.status, 'timeout')
  assert.equal(result.target, 'b')
  assert.match(result.detail, /timed out after 25 ms/)
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeWaits, 0)
  assert.equal(service.stats().activeTimers, 0)
})

test('caller abort and plugin lifetime unload reject with stable cancellation codes', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'running' })
  const agents = new FakeAgents([a, b])
  const caller = setupWait({ services: { agents } })
  const controller = new AbortController()
  const pendingCaller = caller.service.wait({
    agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 60000, signal: controller.signal,
  })
  controller.abort(new Error('stop'))
  await assert.rejects(pendingCaller, (error) => error.code === 'WAIT_ABORTED')
  assert.equal(caller.service.stats().edges, 0)
  assert.equal(caller.service.stats().activeTimers, 0)

  const unload = setupWait({ services: { agents } })
  const pendingUnload = unload.service.wait({ agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 60000 })
  assert.equal(unload.service.stats().activeWaits, 1)
  unload.lifetime.abort(new Error('plugin unloaded'))
  await assert.rejects(pendingUnload, (error) => {
    assert.equal(error.code, 'WAIT_CANCELLED')
    assert.match(error.message, /plugin was unloaded/)
    return true
  })
  assert.equal(unload.service.stats().edges, 0)
  assert.equal(unload.service.stats().activeWaits, 0)
  assert.equal(unload.service.stats().activeTimers, 0)
  const firstDispose = unload.service.dispose()
  const secondDispose = unload.service.dispose()
  assert.deepEqual(firstDispose, secondDispose)
  assert.equal(secondDispose.edges, 0)
})

test('inbox wait reports pre-existing pending input without consuming it', async () => {
  const agent = createFakeAgent({ id: 'a', inbox: {
    nextStep: [{ id: 'pending-1', role: 'user', content: [{ type: 'text', text: 'pending-body' }], source: { kind: 'fixture-test' } }],
    nextTurn: [{ id: 'pending-2', role: 'user', content: [{ type: 'text', text: 'turn-body' }], source: { kind: 'user' } }],
  } })
  const agents = new FakeAgents([agent])
  const { ctx, service } = setupWait({ services: { agents }, cfg: { waitMinTimeoutMs: 1 } })
  const first = await service.wait({ agent, kind: 'inbox', timeoutMs: 1000, rootCallId: 'call-1' })
  assert.equal(first.status, 'inbox')
  assert.equal(first.message_source, 'fixture-test')
  assert.equal(first.message_summary, 'fixture-test: pending-body')
  assert.equal(agent.inbox.nextStep.length, 1)
  assert.equal(agent.inbox.nextTurn.length, 1)
  assert.equal(agent.inbox.nextStep[0].id, 'pending-1')
  assert.equal(service.stats().edges, 0)

  // Same root call does not spin on the same pending id it already reported.
  const repeat = await service.wait({ agent, kind: 'inbox', timeoutMs: 30, rootCallId: 'call-1' })
  assert.equal(repeat.status, 'timeout')
  // A fresh call sees the still-pending input again.
  const fresh = await service.wait({ agent, kind: 'inbox', timeoutMs: 30, rootCallId: 'call-2', source: 'fixture-test' })
  assert.equal(fresh.status, 'inbox')
  assert.equal(fresh.message_id, 'pending-1')

  // Wait for a later insertion without removing what was already queued.
  const pending = service.wait({ agent, kind: 'inbox', timeoutMs: 2000, rootCallId: 'call-3', source: 'wake' })
  assert.equal(service.stats().edges, 1)
  const arrived = { id: 'incoming-1', role: 'user', content: [{ type: 'text', text: 'wake line' }], source: { kind: 'wake', wakeReason: 'monitor' } }
  agent.inbox.nextStep.push(arrived)
  ctx.emit('agent/inbox/inserted', { agent, message: arrived })
  const result = await pending
  assert.equal(result.status, 'inbox')
  assert.equal(result.message_source, 'wake')
  assert.match(result.message_summary, /wake line/)
  assert.equal(agent.inbox.nextStep.some((message) => message.id === 'incoming-1'), true)
  assert.equal(agent.inbox.nextStep.some((message) => message.id === 'pending-1'), true)
  assert.equal(service.stats().edges, 0)
})

test('missing services produce explicit capability errors for every kind', async () => {
  const session = createFakeSession('a')
  const agent = createFakeAgent({ id: 'a', session })
  const agents = new FakeAgents([agent])
  const noAgents = setupWait({ services: {} })
  await assert.rejects(noAgents.service.wait({ agent, kind: 'agent-idle', target: 'a' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /agents service/)
    return true
  })
  await assert.rejects(noAgents.service.wait({ agent, kind: 'inbox' }), (error) => error.code === 'CAPABILITY_UNAVAILABLE')
  const base = setupWait({ services: { agents } })
  await assert.rejects(base.service.wait({ agent, kind: 'job', target: 'j' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /dsh jobs service/)
    return true
  })
  await assert.rejects(base.service.wait({ agent, kind: 'approval' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /approval service/)
    return true
  })
  await assert.rejects(base.service.wait({ agent, kind: 'question' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /userQuestions service/)
    return true
  })
  await assert.rejects(base.service.wait({ agent, kind: 'monitor', target: 'm1' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /monitorRuntime service/)
    return true
  })
})

test('job wait returns terminal immediately, notifies once on settlement, and cleans up', async () => {
  const agent = createFakeAgent({ id: 'a', status: 'running' })
  const agents = new FakeAgents([agent])
  const jobs = new FakeJobs()
  const { ctx, service } = setupWait({ services: { agents, jobs } })
  const terminal = addFakeJob(jobs, { id: 'bash-done', owner: 'a', status: 'completed' })
  const immediate = await service.wait({ agent, kind: 'job', target: 'bash-done', timeoutMs: 1000 })
  assert.equal(immediate.status, 'job-settled')
  assert.equal(immediate.job_status, 'completed')
  assert.equal(service.stats().edges, 0)

  const live = addFakeJob(jobs, { id: 'bash-live', owner: 'a', status: 'running' })
  const pending = service.wait({ agent, kind: 'job', target: 'bash-live', timeoutMs: 2000 })
  assert.equal(service.stats().edges, 1)
  live.status = 'completed'
  const view = jobs.view(live)
  ctx.emit('jobs-test-never', {})
  jobs.emit({ type: 'settled', job: view, cause: 'producer', awaited: false })
  const result = await pending
  assert.equal(result.status, 'job-settled')
  assert.equal(result.job_status, 'completed')
  // A duplicate settle after cleanup must do nothing and not throw.
  jobs.emit({ type: 'settled', job: view, cause: 'producer', awaited: false })
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeTimers, 0)
  await assert.rejects(service.wait({ agent, kind: 'job', target: 'missing' }), (error) => error.code === 'WAIT_TARGET_UNAVAILABLE')
  assert.equal(terminal.status, 'completed')
})

test('job wait ends early on user steer without failing or consuming the steer', async () => {
  const agent = createFakeAgent({ id: 'a', status: 'running' })
  const agents = new FakeAgents([agent])
  const jobs = new FakeJobs()
  const { ctx, service } = setupWait({ services: { agents, jobs } })
  const live = addFakeJob(jobs, { id: 'bash-long', owner: 'a', status: 'running' })
  const startedAt = Date.now()
  const pending = service.wait({ agent, kind: 'job', target: 'bash-long', timeoutMs: 60000 })
  const steerMessage = { id: 'steer-1', role: 'user', content: [{ type: 'text', text: 'stop and look' }], source: { kind: 'user' } }
  agent.inbox.nextStep.push(steerMessage)
  ctx.emit('agent/inbox/inserted', { agent, message: steerMessage })
  const result = await pending
  assert.ok(Date.now() - startedAt < 500)
  assert.equal(result.status, 'interrupted')
  assert.equal(result.reason, 'user-steered')
  assert.equal(result.job_status, 'running')
  assert.match(result.detail, /user steered/)
  assert.equal(agent.inbox.nextStep.some((message) => message.id === 'steer-1'), true)
  assert.equal(live.status, 'running', 'waiting must not kill or settle the job')
  assert.equal(service.stats().edges, 0)

  // Already-pending steer ends a new job wait immediately.
  const pendingAgain = service.wait({ agent, kind: 'job', target: 'bash-long', timeoutMs: 60000 })
  const again = await pendingAgain
  assert.equal(again.status, 'interrupted')
  assert.equal(service.stats().edges, 0)
})

test('job wait rejects on plugin unload and releases graph/timers', async () => {
  const agent = createFakeAgent({ id: 'a', status: 'running' })
  const agents = new FakeAgents([agent])
  const jobs = new FakeJobs()
  const { lifetime, service } = setupWait({ services: { agents, jobs } })
  addFakeJob(jobs, { id: 'bash-unload', owner: 'a', status: 'running' })
  const pending = service.wait({ agent, kind: 'job', target: 'bash-unload', timeoutMs: 60000 })
  assert.equal(service.stats().activeWaits, 1)
  lifetime.abort(new Error('unload'))
  await assert.rejects(pending, (error) => error.code === 'WAIT_CANCELLED')
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeWaits, 0)
  assert.equal(service.stats().activeTimers, 0)
})

test('approval wait resolves already-decided targets immediately and pending targets on event', async () => {
  const session = createFakeSession('a', [
    { type: 'approval/asked', seq: 0, data: { id: 'apr-old', toolName: 'bash' } },
    { type: 'approval/decided', seq: 1, data: { id: 'apr-old', outcome: 'allowed-once' } },
  ])
  const agent = createFakeAgent({ id: 'a', session })
  const agents = new FakeAgents([agent])
  const approval = { request: async () => 'unavailable' }
  const { ctx, service } = setupWait({ services: { agents, approval } })
  const immediate = await service.wait({ agent, kind: 'approval', target: 'apr-old', timeoutMs: 1000 })
  assert.equal(immediate.status, 'approval')
  assert.equal(immediate.approval_outcome, 'allowed-once')
  assert.equal(service.stats().edges, 0)

  const pending = service.wait({ agent, kind: 'approval', target: 'apr-2', timeoutMs: 2000 })
  // History scanning is asynchronous in dsh 0.4 (readEvents); let the waiter register its edge.
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(service.stats().edges, 1)
  session.push({ type: 'approval/decided', data: { id: 'apr-2', outcome: 'rejected' } })
  ctx.emit('session/event', session, session.events[session.events.length - 1])
  const result = await pending
  assert.equal(result.status, 'approval')
  assert.equal(result.approval_outcome, 'rejected')
  assert.match(result.detail, /rejected/)
  assert.equal(service.stats().edges, 0)

  // timeout path is normal (with a small configured lower bound for a fast test)
  const fast = setupWait({ services: { agents, approval }, cfg: { waitMinTimeoutMs: 1 } })
  const timeout = await fast.service.wait({ agent, kind: 'approval', target: 'apr-never', timeoutMs: 20 })
  assert.equal(timeout.status, 'timeout')
})

test('question wait resolves settled targets immediately and pending calls on result/reply', async () => {
  const session = createFakeSession('a', [
    { type: 'tool/call', seq: 0, data: { callId: 'q-old', name: 'ask_user_question', arguments: '{}' } },
    { type: 'tool/result', seq: 1, data: { message: { toolCallId: 'q-old' } } },
    { type: 'tool/call', seq: 2, data: { callId: 'q-live', name: 'ask_user_question', arguments: '{}' } },
  ])
  const agent = createFakeAgent({ id: 'a', session })
  const agents = new FakeAgents([agent])
  const userQuestions = { ask: async () => ({}) }
  const { ctx, service } = setupWait({ services: { agents, userQuestions } })
  const immediate = await service.wait({ agent, kind: 'question', target: 'q-old', timeoutMs: 1000 })
  assert.equal(immediate.status, 'question')
  assert.equal(immediate.question_outcome, 'settled')
  assert.equal(service.stats().edges, 0)

  const pending = service.wait({ agent, kind: 'question', target: 'q-live', timeoutMs: 2000 })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(service.stats().edges, 1)
  session.push({ type: 'tool/result', data: { message: { toolCallId: 'q-live' } } })
  ctx.emit('session/event', session, session.events[session.events.length - 1])
  const result = await pending
  assert.equal(result.status, 'question')
  assert.equal(result.target, 'q-live')
  assert.equal(service.stats().edges, 0)

  const pendingReply = service.wait({ agent, kind: 'question', timeoutMs: 2000 })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(service.stats().edges, 1)
  session.push({ type: 'user/message', data: { id: 'r1', role: 'user', source: { kind: 'user-question-reply', callId: 'q-live' }, content: [] } })
  ctx.emit('session/event', session, session.events[session.events.length - 1])
  const replied = await pendingReply
  assert.equal(replied.status, 'question')
  assert.equal(replied.target, 'q-live')
})

test('monitor kind delegates to its service and cleans up', async () => {
  const agent = createFakeAgent({ id: 'a', status: 'running' })
  const agents = new FakeAgents([agent])
  const pendingWaits = []
  const monitors = {
    get(id, owner) {
      if (id === 'mon-live') return { monitorId: id, ownerSessionId: owner, status: 'running' }
      if (id === 'mon-done') return { monitorId: id, ownerSessionId: owner, status: 'closed' }
      return undefined
    },
    wait(id, options) {
      return new Promise((resolve, reject) => {
        const waiter = { id, resolve, reject, cleanup: () => {} }
        const onAbort = () => {
          const index = pendingWaits.indexOf(waiter)
          if (index >= 0) pendingWaits.splice(index, 1)
          const error = new Error('monitor wait aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (options.signal?.aborted) {
          onAbort()
          return
        }
        options.signal?.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => options.signal?.removeEventListener('abort', onAbort)
        pendingWaits.push(waiter)
      })
    },
  }
  const { service } = setupWait({ services: { agents, monitors, monitorRuntime: monitors }, cfg: { waitMinTimeoutMs: 1 } })
  const terminal = await service.wait({ agent, kind: 'monitor', target: 'mon-done' })
  assert.equal(terminal.status, 'monitor')
  assert.equal(terminal.monitor_event, 'closed')
  const pendingMonitor = service.wait({ agent, kind: 'monitor', target: 'mon-live', timeoutMs: 2000 })
  const monitorWaiter = pendingWaits.shift()
  assert.ok(monitorWaiter)
  monitorWaiter.resolve({ monitorId: 'mon-live', eventKind: 'line', text: 'hello line' })
  const waited = await pendingMonitor
  assert.equal(waited.status, 'monitor')
  assert.equal(waited.monitor_event, 'line')
  assert.match(waited.detail, /hello line/)
  assert.equal(service.stats().edges, 0)

  const timeoutWait = await service.wait({ agent, kind: 'monitor', target: 'mon-live', timeoutMs: 5 })
  assert.equal(timeoutWait.status, 'timeout')
  assert.equal(service.stats().edges, 0)
  assert.equal(service.stats().activeTimers, 0)
  assert.equal(pendingWaits.length, 0, 'timeout cleanup aborts the inner monitor wait without polling')
})

test('wait snapshot/recent outcomes and change notifications form the read-only UI consumption contract', async () => {
  const a = createFakeAgent({ id: 'a', status: 'running' })
  const b = createFakeAgent({ id: 'b', status: 'running' })
  const agents = new FakeAgents([a, b])
  const { ctx, service } = setupWait({ services: { agents } })
  const changes = []
  const off = ctx.on('async/changed', (event) => changes.push(event))
  const pending = service.wait({ agent: a, kind: 'agent-idle', target: 'b', timeoutMs: 2000, reason: 'U4 wait reason' })
  const activeSnapshot = service.snapshot()
  assert.equal(activeSnapshot.active.length, 1)
  assert.equal(activeSnapshot.active[0].kind, 'agent-idle')
  assert.equal(activeSnapshot.active[0].target, 'b')
  assert.equal(activeSnapshot.active[0].reason, 'U4 wait reason')
  assert.equal(activeSnapshot.active[0].timeoutMs, 2000)
  assert.equal(activeSnapshot.active[0].deadlineAt, activeSnapshot.active[0].startedAt + 2000)
  activeSnapshot.active[0].target = 'mutated'
  assert.equal(service.snapshot().active[0].target, 'b', 'snapshot returns copies, never internal wait objects')
  ctx.emit('agent/status', { agent: b, status: 'idle' })
  await pending
  const settledSnapshot = service.snapshot()
  assert.equal(settledSnapshot.active.length, 0)
  assert.equal(settledSnapshot.recent.length, 1)
  assert.equal(settledSnapshot.recent[0].status, 'agent-idle')
  assert.equal(settledSnapshot.recent[0].target, 'b')
  assert.equal(settledSnapshot.recent[0].reason, 'U4 wait reason')
  assert.ok(settledSnapshot.recent[0].endedAt >= settledSnapshot.recent[0].startedAt)
  assert.deepEqual(changes.map((event) => event.phase), ['start', 'settled'])
  assert.equal(changes.every((event) => event.service === 'wait'), true)
  await assert.rejects(service.wait({ agent: a, kind: 'agent-idle', target: 'a', timeoutMs: 1000 }), (error) => error.code === 'WAIT_SELF')
  assert.equal(service.snapshot().recent.at(-1).errorCode, 'WAIT_SELF')
  for (let index = 0; index < 105; index += 1) service.pushRecentOutcome({ kind: 'job', target: 'j-' + index, status: 'settled', detail: '' })
  assert.equal(service.snapshot().recent.length, 100)
  assert.ok(service.snapshot().recent.at(-1).target.endsWith('-104'))
  off()
  await service.dispose()
  assert.equal(service.snapshot().active.length, 0)
  assert.equal(service.snapshot().recent.length, 0)
})
