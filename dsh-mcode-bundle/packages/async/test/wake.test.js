import test from 'node:test'
import assert from 'node:assert/strict'
import { WakeService, evaluateTurnSilence } from '../src/wake.js'
import { TURN_META_RECORD, WAKE_RECORD } from '../src/projection.js'
import { createFakeAgent, createFakeCtx, createFakeSession, FakeAgents } from './helpers.js'

function setupWake(options = {}) {
  const agent = options.agent ?? createFakeAgent({ id: options.id ?? 'a', status: options.status ?? 'running' })
  const agents = new FakeAgents([agent])
  const ctx = createFakeCtx(options.noAgents === true ? {} : { agents })
  const lifetime = new AbortController()
  const probe = []
  const records = []
  const callLog = []
  let messageCounter = 0
  const appendRecord = (session, type, data) => {
    records.push({ sessionId: session.id, type, data })
    callLog.push({ kind: 'record', recordType: type, data })
    return records.length
  }
  const createUserMessage = (input) => {
    const message = {
      id: 'msg-' + String(++messageCounter),
      role: 'user',
      content: input.content,
      source: input.source,
    }
    return message
  }
  const wrapDelivery = (name) => {
    const original = agent[name].bind(agent)
    agent[name] = (message) => {
      callLog.push({ kind: 'deliver', delivery: name, message })
      original(message)
    }
  }
  wrapDelivery('followup')
  wrapDelivery('inject')
  wrapDelivery('steer')
  const service = new WakeService({
    ctx,
    cfg: options.cfg ?? {},
    lifetime: lifetime.signal,
    probe: (record) => probe.push(record),
    appendRecord,
    createUserMessage,
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
  })
  return { ctx, agent, agents, lifetime, probe, records, callLog, service }
}

test('busy owner receives inject/steer without opening a new Turn and record precedes delivery', async () => {
  const { agent, callLog, records, service } = setupWake({ status: 'running', cfg: { wakeMaxConsecutiveWakes: 2 } })
  const result = await service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: 'line event' })
  assert.equal(result.outcome, 'inject')
  assert.equal(result.delivery, 'inject')
  assert.equal(agent.status, 'running')
  assert.equal(agent.deliveries.length, 1)
  assert.equal(agent.deliveries[0].kind, 'inject')
  assert.equal(agent.deliveries[0].message.source.kind, 'wake')
  assert.equal(agent.deliveries[0].message.source.wakeReason, 'monitor')
  assert.equal(agent.deliveries[0].message.source.originSourceKind, 'monitor')
  assert.notEqual(agent.deliveries[0].message.source.kind, 'user')
  assert.equal(records.length, 1)
  assert.equal(records[0].type, WAKE_RECORD)
  assert.equal(records[0].data.outcome, 'inject')
  assert.equal(callLog[0].kind, 'record', 'SessionEvent must commit before delivery')
  assert.equal(callLog[1].kind, 'deliver')
  assert.equal(callLog[1].delivery, 'inject')

  const steered = await service.deliver({
    agent, reason: 'monitor', sourceKind: 'monitor', text: 'monitor note', busyDelivery: 'steer',
  })
  assert.equal(steered.outcome, 'steer')
  assert.equal(agent.deliveries[1].kind, 'steer')
  assert.equal(agent.deliveries.filter((entry) => entry.kind === 'followup').length, 0)
  assert.equal(agent.status, 'running', 'steer on a busy owner must not open a new Turn')
})

test('idle owner wakes with followup and budget exhaustion degrades to inject', async () => {
  const { agent, service } = setupWake({ status: 'idle', cfg: { wakeMaxConsecutiveWakes: 2 } })
  const first = await service.deliver({ agent, reason: 'background_task', sourceKind: 'background_task', text: 'one' })
  assert.equal(first.outcome, 'followup')
  assert.equal(agent.deliveries[0].kind, 'followup')
  agent.status = 'idle'
  const second = await service.deliver({ agent, reason: 'background_task', sourceKind: 'background_task', text: 'two' })
  assert.equal(second.outcome, 'followup')
  assert.equal(second.budgetExhausted, false)
  agent.status = 'idle'
  const third = await service.deliver({ agent, reason: 'background_task', sourceKind: 'background_task', text: 'three' })
  assert.equal(third.outcome, 'degraded')
  assert.equal(third.delivery, 'inject')
  assert.equal(third.budgetExhausted, true)
  assert.equal(agent.deliveries[2].kind, 'inject')
  assert.equal(agent.status, 'idle', 'degraded wake must not open a new Turn')
  const metrics = service.getMetrics()
  assert.equal(metrics.followup, 2)
  assert.equal(metrics.degraded, 1)
  assert.equal(metrics.delivered, 3)
})

test('user input claim restores the wake budget while wake claims do not', async () => {
  const { agent, service } = setupWake({ status: 'idle', cfg: { wakeMaxConsecutiveWakes: 1 } })
  await service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: 'first' })
  agent.status = 'idle'
  const exhausted = await service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: 'second' })
  assert.equal(exhausted.outcome, 'degraded')
  assert.equal(service.getMetrics().budgetResets, 0)

  service.onUserClaim(agent, { source: { kind: 'wake', wakeReason: 'monitor' } })
  agent.status = 'idle'
  const stillDegraded = await service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: 'third' })
  assert.equal(stillDegraded.outcome, 'degraded')
  assert.equal(service.getMetrics().budgetResets, 0)

  service.onUserClaim(agent, { source: { kind: 'user' } })
  assert.equal(service.getMetrics().budgetResets, 1)
  agent.status = 'idle'
  const restored = await service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: 'fourth' })
  assert.equal(restored.outcome, 'followup')
  assert.equal(agent.deliveries.at(-1).kind, 'followup')
})

test('forged/user-impersonating sources are refused before any record or delivery', async () => {
  const { agent, records, service } = setupWake({ status: 'idle' })
  const variants = [
    { reason: 'user', sourceKind: 'user', text: 'fake user' },
    { reason: 'monitor', sourceKind: 'user', text: 'fake user kind' },
    { reason: 'user_answer', sourceKind: 'user_answer', text: 'fake answer' },
    { reason: 'evil', sourceKind: 'evil', text: 'unknown source' },
    { reason: 'monitor', sourceKind: 'monitor', text: 'forged metadata', metadata: { source: { kind: 'user' } } },
    { reason: 'monitor', sourceKind: 'monitor', text: 'unknown metadata', metadata: { source: { kind: 'evil' } } },
  ]
  for (const variant of variants) {
    await assert.rejects(service.deliver({ agent, ...variant }), (error) => {
      assert.equal(error.code, 'WAKE_FORGED_SOURCE')
      assert.match(error.message, /may never impersonate user input/i)
      return true
    })
  }
  assert.equal(records.length, 0)
  assert.equal(agent.deliveries.length, 0)
  assert.equal(service.getMetrics().rejected, variants.length)
  await assert.rejects(service.deliver({ agent, reason: 'monitor', sourceKind: 'monitor', text: '  ' }), (error) => error.code === 'WAKE_INVALID')
  assert.equal(records.length, 0)
})

test('dedupe and backoff suppress repeated wakes and report metrics', async () => {
  const deduped = setupWake({ status: 'idle', cfg: { wakeMaxConsecutiveWakes: 10, wakeDedupeWindowMs: 5000 } })
  const first = await deduped.service.deliver({
    agent: deduped.agent, reason: 'monitor', sourceKind: 'monitor', text: 'same line', dedupeKey: 'mon:line:1',
  })
  assert.equal(first.outcome, 'followup')
  deduped.agent.status = 'idle'
  const second = await deduped.service.deliver({
    agent: deduped.agent, reason: 'monitor', sourceKind: 'monitor', text: 'same line', dedupeKey: 'mon:line:1',
  })
  assert.equal(second.outcome, 'deduped')
  assert.equal(second.delivery, 'deduped')
  assert.equal(deduped.agent.deliveries.length, 1)
  assert.equal(deduped.records.length, 2)
  assert.equal(deduped.records[1].data.outcome, 'deduped')
  assert.equal(deduped.records[1].data.messageId, null)
  assert.equal(deduped.service.getMetrics().deduped, 1)
  assert.equal(deduped.service.getMetrics().delivered, 1)
  assert.ok(deduped.probe.some((entry) => entry.event === 'wake-suppressed' && entry.outcome === 'deduped'))

  const backoff = setupWake({ status: 'idle', cfg: { wakeMaxConsecutiveWakes: 10, wakeDedupeWindowMs: 0, wakeBackoffMs: 5000 } })
  const a = await backoff.service.deliver({ agent: backoff.agent, reason: 'monitor', sourceKind: 'monitor', text: 'a', dedupeKey: 'k1' })
  assert.equal(a.outcome, 'followup')
  backoff.agent.status = 'idle'
  const b = await backoff.service.deliver({ agent: backoff.agent, reason: 'monitor', sourceKind: 'monitor', text: 'b', dedupeKey: 'k2' })
  assert.equal(b.outcome, 'backoff')
  assert.equal(b.delivery, 'backoff')
  assert.equal(backoff.agent.deliveries.length, 1)
  assert.equal(backoff.service.getMetrics().backoff, 1)
  assert.equal(backoff.records[1].data.outcome, 'backoff')
})

test('dedupe window decays and no-agent/missing-service/disposed paths are explicit', async () => {
  let clockMs = 1000
  const shortWindow = setupWake({
    status: 'idle',
    cfg: { wakeDedupeWindowMs: 5, wakeMaxConsecutiveWakes: 10 },
    now: () => clockMs,
  })
  await shortWindow.service.deliver({ agent: shortWindow.agent, reason: 'monitor', sourceKind: 'monitor', text: 'one', dedupeKey: 'k' })
  clockMs += 15
  shortWindow.agent.status = 'idle'
  const after = await shortWindow.service.deliver({ agent: shortWindow.agent, reason: 'monitor', sourceKind: 'monitor', text: 'two', dedupeKey: 'k' })
  assert.equal(after.outcome, 'followup')

  const noAgents = setupWake({ noAgents: true })
  await assert.rejects(noAgents.service.deliver({ agent: noAgents.agent, reason: 'monitor', sourceKind: 'monitor', text: 'x' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /agents service/)
    return true
  })

  const missingOwner = setupWake({ status: 'idle' })
  const outcome = await missingOwner.service.deliver({ sessionId: 'nobody', reason: 'monitor', sourceKind: 'monitor', text: 'x' })
  assert.equal(outcome.outcome, 'no-agent')
  assert.equal(outcome.delivery, 'no-agent')
  assert.equal(missingOwner.service.getMetrics().noAgent, 1)
  assert.equal(missingOwner.records.length, 0)

  const disposing = setupWake({ status: 'idle' })
  disposing.service.dispose()
  disposing.service.dispose()
  assert.equal(disposing.service.stats().dedupeEntries, 0)
  await assert.rejects(disposing.service.deliver({ agent: disposing.agent, reason: 'monitor', sourceKind: 'monitor', text: 'x' }), (error) => {
    assert.equal(error.code, 'CAPABILITY_UNAVAILABLE')
    assert.match(error.message, /disposed/)
    return true
  })
})

test('silent Turn decision is pure and matches system-only no-text rules', () => {
  const wakeMessage = (reason) => ({
    type: 'user/message',
    seq: 1,
    data: {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text: 'wake body' }],
      source: { kind: 'wake', wakeReason: reason, originSourceKind: reason, silentEligible: true },
    },
  })
  const baseEvents = (content) => [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    wakeMessage('background_task'),
    {
      type: 'assistant/message',
      seq: 2,
      data: { message: { id: 'a1', role: 'assistant', content, source: { kind: 'model', provider: 'p', model: 'm' } } },
    },
  ]
  const silent = evaluateTurnSilence(baseEvents([{ type: 'text', text: '' }]), 1)
  assert.equal(silent.silent, true)
  assert.deepEqual(silent.wakeReasons, ['background_task'])
  assert.equal(silent.consumedUserInput, false)
  assert.equal(silent.visibleText, false)

  const visible = evaluateTurnSilence(baseEvents([{ type: 'text', text: 'visible answer' }]), 1)
  assert.equal(visible.silent, false)
  assert.equal(visible.visibleText, true)

  const userTurn = evaluateTurnSilence([
    ...baseEvents([{ type: 'text', text: '' }]).slice(0, 2),
    { type: 'user/message', seq: 3, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'user' }], source: { kind: 'user' } } },
  ], 1)
  assert.equal(userTurn.silent, false)
  assert.equal(userTurn.consumedUserInput, true)

  const nonSilenceable = evaluateTurnSilence([
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    wakeMessage('user'),
    { type: 'assistant/message', seq: 2, data: { message: { content: [] } } },
  ], 1)
  assert.equal(nonSilenceable.silent, false)

  const noTurnStart = evaluateTurnSilence([wakeMessage('monitor')], 1)
  assert.equal(noTurnStart.silent, false)
  assert.deepEqual(noTurnStart.wakeReasons, [])
})

test('onTurnStopping appends silent metadata once per woken Turn and skips ordinary Turns', async () => {
  const events = [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    {
      type: 'user/message',
      seq: 1,
      data: {
        id: 'm1', role: 'user', content: [{ type: 'text', text: 'wake body' }],
        source: { kind: 'wake', wakeReason: 'monitor', originSourceKind: 'monitor', silentEligible: true },
      },
    },
    { type: 'assistant/message', seq: 2, data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '' }] } } },
  ]
  const session = createFakeSession('a', events)
  const agent = createFakeAgent({ id: 'a', status: 'idle', session })
  const setup = setupWake({ agent, status: 'idle' })
  await setup.service.onTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
  await setup.service.onTurnStopping({ agent, turn: 1, signal: new AbortController().signal })
  const metas = setup.records.filter((record) => record.type === TURN_META_RECORD)
  assert.equal(metas.length, 1)
  assert.equal(metas[0].data.silent, true)
  assert.deepEqual(metas[0].data.wakeReasons, ['monitor'])
  assert.equal(setup.service.getMetrics().silentTurns, 1)
  assert.ok(setup.probe.some((entry) => entry.event === 'turn-meta' && entry.silent === true))

  const ordinarySession = createFakeSession('b', [
    { type: 'turn/start', seq: 0, data: { turn: 1 } },
    { type: 'user/message', seq: 1, data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 2, data: { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'answer' }] } } },
  ])
  const ordinary = createFakeAgent({ id: 'b', status: 'idle', session: ordinarySession })
  await setup.service.onTurnStopping({ agent: ordinary, turn: 1, signal: new AbortController().signal })
  assert.equal(setup.records.filter((record) => record.type === TURN_META_RECORD).length, 1)
})
