import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'
import {
  normalizeConfig,
  parseVerdict,
  renderTranscript,
  selectReviewControls,
  selectReviewRoute,
} from '../src/policy.js'
import { inspectColdState } from '../src/cold.js'

class FakeSession {
  constructor(id, header = { origin: 'root' }) {
    this.id = id
    this.header = header
    this.events = []
    this.seq = 0
    this.messages = []
    this.requestHeaderValue = { config: { provider: 'main-provider', model: 'main-model' } }
  }
  snapshotEvents() {
    return this.events
  }
  deriveMessages() {
    return this.messages
  }
  requestHeader() {
    return this.requestHeaderValue
  }
  appendEvent(type, data) {
    const event = { seq: ++this.seq, type, data }
    this.events.push(event)
    this.ctx.emit('session/event', this, event)
    return event
  }
}

class FakeAgents {
  constructor() {
    this.map = new Map()
  }
  add(agent) {
    this.map.set(String(agent.id), agent)
    return agent
  }
  get(id) {
    return this.map.get(String(id))
  }
  list() {
    return [...this.map.values()]
  }
  remove(id) {
    this.map.delete(String(id))
  }
}

function createFakeCtx(services = {}) {
  const map = { ...services }
  const listeners = new Map()
  const effectDisposers = []
  const emit = (name, ...args) => {
    const entries = listeners.get(name)
    if (entries === undefined) return
    for (const entry of [...entries]) {
      try {
        const result = entry.fn(...args)
        if (result && typeof result.then === 'function') {
          result.catch((error) => {
            if (name !== 'session/event' && name !== 'session/disposed') throw error
          })
        }
      } catch (error) {
        if (name !== 'session/event' && name !== 'session/disposed') throw error
      }
    }
  }
  const ctx = {
    get(name) {
      return map[name]
    },
    on(name, fn, options = {}) {
      const prepend = options === true || options?.prepend === true
      let entries = listeners.get(name)
      if (entries === undefined) {
        entries = []
        listeners.set(name, entries)
      }
      const entry = { fn }
      if (prepend) entries.unshift(entry)
      else entries.push(entry)
      return () => {
        const index = entries.indexOf(entry)
        if (index >= 0) {
          entries.splice(index, 1)
          return true
        }
        return false
      }
    },
    emit,
    effect(create) {
      const iterator = create()
      const owned = []
      let step = iterator.next()
      while (!step.done) {
        if (typeof step.value !== 'function') throw new TypeError('fake effect expects disposers')
        owned.push(step.value)
        step = iterator.next()
      }
      let disposed = false
      const dispose = async () => {
        if (disposed) return
        disposed = true
        for (let index = owned.length - 1; index >= 0; index -= 1) {
          await owned[index]()
        }
      }
      effectDisposers.push(dispose)
      return dispose
    },
    listenerCount() {
      let total = 0
      for (const entries of listeners.values()) total += entries.length
      return total
    },
    async runPreExecute(exec, terminal = async () => ({ kind: 'allow' })) {
      const entries = [...(listeners.get('tools/pre-execute') ?? [])].map(entry => entry.fn)
      let next = async () => terminal(exec)
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const current = next
        const fn = entries[index]
        next = () => fn(exec, current)
      }
      return next()
    },
    async disposeAll() {
      for (const dispose of effectDisposers) await dispose()
    },
    listeners,
    services: map,
  }
  return ctx
}

function makeFakeGoals(ctx, initial) {
  const goals = new Map()
  if (initial !== undefined) goals.set(String(initial.agentId), { ...initial.goal })
  const emitChanged = (agent, operation, view) => {
    ctx.emit('goal/changed', {
      agent,
      change: {
        operation,
        ref: { id: view.id, revision: view.revision },
        goal: { ...view },
      },
    })
  }
  const viewOf = rec => ({ ...rec })
  return {
    goals,
    get(agent) {
      const rec = goals.get(String(agent.id))
      return rec === undefined ? undefined : viewOf(rec)
    },
    disarm(agent) {
      const rec = goals.get(String(agent.id))
      if (rec === undefined) return undefined
      rec.activation = 'disarmed'
      return viewOf(rec)
    },
    complete(agent, ref) {
      const rec = goals.get(String(agent.id))
      if (rec === undefined || rec.id !== ref.id || rec.revision !== ref.revision) throw new Error('stale goal ref')
      if (rec.phase !== 'active' && rec.phase !== 'paused' && rec.phase !== 'blocked') throw new Error('invalid transition')
      rec.phase = 'complete'
      rec.activation = 'disarmed'
      rec.revision += 1
      const view = viewOf(rec)
      emitChanged(agent, 'complete', view)
      return view
    },
    block(agent, ref, reason) {
      const rec = goals.get(String(agent.id))
      if (rec === undefined || rec.id !== ref.id || rec.revision !== ref.revision) throw new Error('stale goal ref')
      if (rec.phase !== 'active') throw new Error('invalid transition')
      rec.phase = 'blocked'
      rec.blockedReason = reason
      rec.activation = 'disarmed'
      rec.revision += 1
      const view = viewOf(rec)
      emitChanged(agent, 'block', view)
      return view
    },
    pause(agent, ref) {
      const rec = goals.get(String(agent.id))
      if (rec === undefined || rec.id !== ref.id || rec.revision !== ref.revision) throw new Error('stale goal ref')
      rec.phase = 'paused'
      rec.activation = 'disarmed'
      rec.revision += 1
      const view = viewOf(rec)
      emitChanged(agent, 'pause', view)
      return view
    },
    resume(agent, ref) {
      const rec = goals.get(String(agent.id))
      if (rec === undefined || rec.id !== ref.id || rec.revision !== ref.revision) throw new Error('stale goal ref')
      rec.phase = 'active'
      rec.activation = 'armed'
      rec.revision += 1
      const view = viewOf(rec)
      emitChanged(agent, 'resume', view)
      return view
    },
  }
}

function makeFakeLlm() {
  const calls = []
  let responder = () => '{"verdict":"met","reason":"done"}'
  return {
    calls,
    setResponder(fn) {
      responder = fn
    },
    async prepareCall(config, signal, configure) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      const model = {
        provider: config.provider,
        id: config.model,
        name: config.model,
        reasoning: { efforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], defaultEffort: 'high' },
      }
      const controls = configure === undefined ? config : configure({}, model)
      const resolved = {
        provider: config.provider,
        model: config.model,
        ...(controls.reasoningEffort === undefined ? {} : { reasoningEffort: controls.reasoningEffort }),
      }
      return {
        config: resolved,
        stream(options) {
          calls.push({ prepared: resolved, options })
          return (async function* () {
            const text = await responder(options)
            if (signal?.aborted) throw signal.reason ?? new Error('aborted')
            const half = Math.max(1, Math.floor(text.length / 2))
            yield { type: 'text-delta', index: 0, text: text.slice(0, half) }
            yield { type: 'text-delta', index: 0, text: text.slice(half) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
}

function makeFakeAgent(ctx, id, session, options = {}) {
  const agent = {
    id,
    session,
    status: 'idle',
    inbox: { hasPending: false, nextStep: [], nextTurn: [] },
    followed: [],
    whenIdle() {
      return Promise.resolve()
    },
    followup(message) {
      this.followed.push(message)
      this.inbox.nextTurn.push(message)
      if (this.status === 'idle') {
        this.status = 'running'
        ctx.emit('agent/status', { agent: this, status: 'running' })
      }
    },
  }
  return agent
}

function startTurn(session, agent, { userText, tool = false } = {}) {
  agent.inbox.nextStep.splice(0)
  agent.inbox.nextTurn.splice(0)
  agent.inbox.hasPending = false
  if (agent.status === 'idle') {
    agent.status = 'running'
    session.ctx.emit('agent/status', { agent, status: 'running' })
  }
  const turn = (session.turn ?? 0) + 1
  session.turn = turn
  session.appendEvent('turn/start', { turn })
  if (userText !== undefined) {
    const message = {
      id: 'user-' + turn,
      role: 'user',
      content: [{ type: 'text', text: userText }],
      source: { kind: 'user' },
    }
    session.messages.push(message)
    session.appendEvent('user/message', message)
  }
  if (tool) {
    session.appendEvent('tool/call', {
      callId: 'tool-' + turn,
      name: 'bash',
      arguments: '{}',
    })
    session.messages.push({
      id: 'tool-result-' + turn,
      role: 'tool',
      toolCallId: 'tool-' + turn,
      content: [{ type: 'text', text: 'command output' }],
    })
  }
  return turn
}

function endTurn(session, agent, turn, reason = 'completed') {
  session.appendEvent('turn/end', { turn, reason: { kind: reason } })
  agent.status = 'idle'
  session.ctx.emit('agent/status', { agent, status: 'idle' })
}

const micro = () => new Promise(resolve => setTimeout(resolve, 0))

function baseSetup(config = {}) {
  const session = new FakeSession('s1')
  const agents = new FakeAgents()
  const ctx = createFakeCtx({ agents })
  session.ctx = ctx
  const agent = makeFakeAgent(ctx, 's1', session)
  agents.add(agent)
  const goal = {
    id: 'goal-1',
    revision: 1,
    objective: 'Ship the auth migration and prove tests pass',
    phase: 'active',
    maxGoalRounds: 8,
    roundsStarted: 0,
    createdAt: 1,
    updatedAt: 1,
    activation: 'armed',
  }
  const goals = makeFakeGoals(ctx, { agentId: 's1', goal })
  const llm = makeFakeLlm()
  const jobs = {
    records: [],
    events: {
      subscriptions: [],
      subscribe(filter, listener) {
        const entry = { filter, listener }
        this.subscriptions.push(entry)
        return () => {
          const index = this.subscriptions.indexOf(entry)
          if (index >= 0) this.subscriptions.splice(index, 1)
        }
      },
    },
  }
  const monitors = { rows: [] }
  const projections = { pendingQuestions: new Map(), getProjections(sessionRef) { return { values: { userQuestions: { active: this.pendingQuestions.get(String(sessionRef.id)) ?? [], settled: [] } } } } }
  ctx.services.goals = goals
  ctx.services.llm = llm
  ctx.services.jobs = {
    list(owner) {
      return jobs.records.filter(job => job.owner === owner)
    },
    events: jobs.events,
  }
  ctx.services.monitorRuntime = {
    list(owner) {
      return monitors.rows.filter(row => row.owner === owner)
    },
  }
  ctx.services.sessionProjections = projections
  apply(ctx, {
    probeFile: '',
    ...config,
  })
  return { ctx, session, agent, agents, goals, llm, jobs, monitors, projections }
}

test('verdict protocol and transcript hide goal-management calls', () => {
  assert.deepEqual(parseVerdict('{"verdict":"met","reason":"tests pass"}'), { verdict: 'met', reason: 'tests pass' })
  assert.deepEqual(
    parseVerdict('```json\n{"verdict":"not_met","reason":"missing test run","instruction":"Run npm test"}\n```'),
    { verdict: 'not_met', reason: 'missing test run', instruction: 'Run npm test' },
  )
  assert.deepEqual(parseVerdict('{"verdict":"impossible","reason":"missing credentials"}'), { verdict: 'impossible', reason: 'missing credentials' })
  assert.throws(() => parseVerdict('{"verdict":"met","reason":"ok","extra":1}'))
  assert.throws(() => parseVerdict('not json'))

  const agent = {
    session: {
      deriveMessages: () => [
        { role: 'system', content: [{ type: 'text', text: 'secret system' }] },
        { role: 'user', content: [{ type: 'text', text: 'implement auth migration' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Implemented and verified.' }, { type: 'tool-call', id: 'g1', name: 'update_goal', arguments: '{"action":"complete"}' }] },
        { role: 'tool', toolCallId: 'g1', content: [{ type: 'text', text: 'goal completed' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'bash', arguments: '{"cmd":"npm test"}' }] },
        { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: 'tests passed' }] },
      ],
    },
  }
  const rendered = renderTranscript(agent)
  assert.match(rendered, /implement auth migration/)
  assert.match(rendered, /Implemented and verified/)
  assert.match(rendered, /tests passed/)
  assert.doesNotMatch(rendered, /secret system/)
  assert.doesNotMatch(rendered, /update_goal|goal completed/)
})

test('config route selection prefers explicit reviewer model and least effort', () => {
  const cfg = normalizeConfig({ reviewProvider: 'review-provider', reviewModel: 'review-model' })
  assert.equal(cfg.checkinDefaultMs, 1_800_000)
  assert.equal(cfg.maxIdleCheckins, 3)
  assert.equal(cfg.continuationBlockCap, 8)
  assert.throws(() => normalizeConfig({ reviewProvider: 'only-provider' }))
  const route = selectReviewRoute(cfg, { session: { requestHeader: () => ({ config: { provider: 'main', model: 'main' } }) } })
  assert.deepEqual(route, { provider: 'review-provider', model: 'review-model', independent: true })
  const fallback = selectReviewRoute(normalizeConfig({}), { session: { requestHeader: () => ({ config: { provider: 'main', model: 'main' } }) } })
  assert.deepEqual(fallback, { provider: 'main', model: 'main', independent: false })
  const controls = selectReviewControls({}, { reasoning: { efforts: [{ id: 'low' }, { id: 'max' }] } })
  assert.equal(controls.reasoningEffort, 'low')
  const configured = selectReviewControls({}, { reasoning: { efforts: [{ id: 'low' }] } }, 'high')
  assert.equal(configured.reasoningEffort, 'high')
})

test('cold inspection waits for idle, inbox, jobs, monitors, subagents, questions and approvals', () => {
  const { ctx, session, agent, agents, projections, jobs, monitors } = baseSetup()
  assert.equal(inspectColdState(ctx, agent, session).cold, true)

  agent.status = 'running'
  assert.equal(inspectColdState(ctx, agent, session).cold, false)
  agent.status = 'idle'

  agent.inbox.hasPending = true
  assert.equal(inspectColdState(ctx, agent, session).cold, false)
  agent.inbox.hasPending = false

  jobs.records.push({ id: 'job-1', owner: 's1', kind: 'shell', label: 'npm test', status: 'running' })
  const jobInfo = inspectColdState(ctx, agent, session)
  assert.equal(jobInfo.cold, false)
  assert.equal(jobInfo.backgroundTasks[0].type, 'job')
  jobs.records[0].status = 'completed'
  assert.equal(inspectColdState(ctx, agent, session).cold, true)

  monitors.rows.push({ id: 'mon-1', owner: 's1', label: 'watch', status: 'running' })
  assert.equal(inspectColdState(ctx, agent, session).cold, false)
  monitors.rows = []

  const childSession = new FakeSession('child', { origin: 'subagent', parentSession: 's1' })
  childSession.ctx = ctx
  const child = makeFakeAgent(ctx, 'child', childSession)
  child.status = 'running'
  agents.add(child)
  assert.equal(inspectColdState(ctx, agent, session).cold, false)
  agents.remove('child')

  projections.pendingQuestions.set('s1', [{ callId: 'q1', questions: [], state: 'continued' }])
  assert.equal(inspectColdState(ctx, agent, session).cold, false)
  projections.pendingQuestions.set('s1', [])

  const approvalSession = new FakeSession('s2')
  approvalSession.events.push({ seq: 1, type: 'approval/asked', data: { id: 'a1' } })
  const approvalAgent = makeFakeAgent(ctx, 's2', approvalSession)
  agents.add(approvalAgent)
  assert.equal(inspectColdState(ctx, approvalAgent, approvalSession).cold, false)
  approvalSession.events.push({ seq: 2, type: 'approval/decided', data: { id: 'a1', outcome: 'allowed' } })
  assert.equal(inspectColdState(ctx, approvalAgent, approvalSession).cold, true)
})

test('turn end disarms immediately, waits for cold, then independent review completes goal', async () => {
  const { session, agent, goals, llm } = baseSetup({ reviewProvider: 'review-provider', reviewModel: 'review-model' })
  session.messages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Ship the auth migration' }], source: { kind: 'user' } },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Migration complete; npm test passed.' }] },
  ]
  llm.setResponder(() => '{"verdict":"met","reason":"The transcript shows the migration and passing tests."}')
  const turn = startTurn(session, agent, { userText: 'Ship the auth migration' })
  // The turn is still numbered here but force reviewed through turn/end only
  assert.equal(goals.get(agent).phase, 'active')
  // append turn/end manually while agent is still running so disarm is synchronous
  session.appendEvent('turn/end', { turn, reason: { kind: 'completed' } })
  assert.equal(goals.get(agent).activation, 'disarmed')
  assert.equal(llm.calls.length, 0)
  agent.status = 'idle'
  session.ctx.emit('agent/status', { agent, status: 'idle' })
  await micro()
  assert.equal(llm.calls.length, 1)
  assert.equal(llm.calls[0].prepared.provider, 'review-provider')
  assert.equal(llm.calls[0].prepared.model, 'review-model')
  assert.equal(llm.calls[0].options.purpose, 'goal-review')
  assert.equal(llm.calls[0].options.tools, undefined)
  assert.equal(goals.get(agent).phase, 'complete')
  assert.equal(agent.followed.length, 0)
})

test('not_met feeds concrete next step into a new turn, then met completes', async () => {
  const { session, agent, goals, llm } = baseSetup({ reviewProvider: 'review-provider', reviewModel: 'review-model' })
  let responseIndex = 0
  llm.setResponder(() => {
    responseIndex += 1
    if (responseIndex === 1) {
      return '{"verdict":"not_met","reason":"auth test was never executed","instruction":"Run the auth test suite and fix the failing assertion."}'
    }
    return '{"verdict":"met","reason":"Auth tests pass after the fix."}'
  })
  session.messages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Ship the auth migration' }], source: { kind: 'user' } },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Changed auth files.' }] },
  ]
  const firstTurn = startTurn(session, agent, { userText: 'Ship the auth migration' })
  endTurn(session, agent, firstTurn)
  await micro()
  assert.equal(llm.calls.length, 1)
  assert.equal(agent.followed.length, 1)
  const followup = agent.followed[0]
  assert.equal(followup.source.kind, 'goal-review')
  assert.equal(followup.source.round, 1)
  assert.match(followup.content[0].text, /Next step: Run the auth test suite and fix the failing assertion\./)
  assert.match(followup.content[0].text, /Do not call update_goal/)
  assert.equal(goals.get(agent).phase, 'active')
  assert.equal(goals.get(agent).activation, 'armed')

  const secondTurn = startTurn(session, agent, { tool: true })
  endTurn(session, agent, secondTurn)
  await micro()
  assert.equal(llm.calls.length, 2)
  assert.equal(goals.get(agent).phase, 'complete')
})

test('background work defers evaluation, check-in deadline fires, and job settle triggers cold review', async () => {
  const { session, agent, goals, llm, jobs } = baseSetup({
    reviewProvider: 'review-provider',
    reviewModel: 'review-model',
    checkinDefaultMs: 20,
    maxIdleCheckins: 3,
  })
  jobs.records.push({ id: 'job-1', owner: 's1', kind: 'shell', label: 'npm test', status: 'running', progress: '1/2' })
  session.messages = [
    { id: 'm1', role: 'user', content: [{ type: 'text', text: 'Ship the auth migration' }], source: { kind: 'user' } },
    { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'Started background test run.' }] },
  ]
  llm.setResponder(() => '{"verdict":"met","reason":"Background run completed and transcript confirms it."}')
  const turn = startTurn(session, agent, { userText: 'Ship the auth migration' })
  endTurn(session, agent, turn)
  await micro()
  await micro()
  assert.equal(llm.calls.length, 0)
  assert.equal(agent.followed.length, 0)
  assert.equal(goals.get(agent).activation, 'disarmed')

  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(agent.followed.length, 1)
  const checkin = agent.followed[0]
  assert.equal(checkin.source.kind, 'goal-checkin')
  assert.equal(checkin.source.checkin, 1)
  assert.match(checkin.content[0].text, /job-1/)
  assert.match(checkin.content[0].text, /npm test/)
  assert.equal(goals.get(agent).activation, 'armed')

  const checkinTurn = startTurn(session, agent, { tool: true })
  endTurn(session, agent, checkinTurn)
  await micro()
  assert.equal(llm.calls.length, 0)
  jobs.records[0].status = 'completed'
  for (const entry of [...jobs.events.subscriptions]) {
    entry.listener({ type: 'settled', job: jobs.records[0], awaited: false })
  }
  await micro()
  assert.equal(llm.calls.length, 1)
  assert.equal(goals.get(agent).phase, 'complete')
})

test('update_goal complete/blocked gate denies only active matching goal and disposal cleans up', async () => {
  const { ctx, goals, agent } = baseSetup()
  const completeExec = {
    name: 'update_goal',
    arguments: { goal_id: 'goal-1', revision: 1, action: 'complete' },
    agent,
  }
  const complete = await ctx.runPreExecute(completeExec)
  assert.equal(complete.kind, 'deny')
  assert.match(complete.reason, /independent reviewer/)
  const blocked = await ctx.runPreExecute({
    name: 'update_goal',
    arguments: { goal_id: 'goal-1', revision: 1, action: 'blocked', blocked_reason: 'missing key' },
    agent,
  })
  assert.equal(blocked.kind, 'deny')
  const edit = await ctx.runPreExecute({
    name: 'update_goal',
    arguments: { goal_id: 'goal-1', revision: 1, action: 'edit', objective: 'new' },
    agent,
  })
  assert.equal(edit.kind, 'allow')
  const other = await ctx.runPreExecute({ name: 'bash', arguments: {}, agent })
  assert.equal(other.kind, 'allow')
  assert.equal(goals.get(agent).phase, 'active')
  await ctx.disposeAll()
  assert.equal(ctx.listenerCount(), 0)
})
