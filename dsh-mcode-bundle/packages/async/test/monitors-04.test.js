import test from 'node:test'
import assert from 'node:assert/strict'
import { Monitors } from '../src/monitors.js'
import { WakeService } from '../src/wake.js'
import { createAsyncProjectionDefinition } from '../src/projection.js'
import { createFakeAgent, createFakeCtx, FakeAgents, FakeJobs } from './helpers.js'

function setup() {
  const agent = createFakeAgent({ id: 'a', status: 'running' })
  const agents = new FakeAgents([agent])
  const jobs = new FakeJobs()
  const ctx = createFakeCtx({ agents, jobs })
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
  const wake = new WakeService({
    ctx,
    cfg: { wakeMaxConsecutiveWakes: 5 },
    lifetime: lifetime.signal,
    probe: emitProbe,
    appendRecord: () => 1,
    createUserMessage: (input) => ({ id: 'm', role: 'user', content: input.content, source: input.source }),
  })
  const monitors = new Monitors({
    ctx,
    cfg: {},
    lifetime: lifetime.signal,
    probe: emitProbe,
    wake,
    appendRecord: () => 1,
    readProjection: (session) => {
      const def = createAsyncProjectionDefinition()
      let state = def.init({ id: session.id }, 0)
      const events = typeof session.readEvents === 'function' ? session.events : session.snapshotEvents()
      for (const event of events) state = def.apply(state, event)
      return state
    },
  })
  return { agent, agents, jobs, ctx, lifetime, probe, monitors, waitEvent }
}

test('monitor job spec passes description to dsh 0.4 JobView and ignores detached job events', async () => {
  const s = setup()
  s.jobs.attachController('test')
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const targetId = s.jobs.start({ kind: 'bash', label: 'build', owner: 'a', run: () => ({ cancel: () => {}, done }) })
  const specs = []
  const originalStart = s.jobs.start.bind(s.jobs)
  s.jobs.start = (spec) => { specs.push(spec); return originalStart(spec) }
  const started = await s.monitors.start({
    agent: s.agent,
    source: { type: 'job', jobId: targetId },
    label: 'watch build',
    description: 'watching build progress for 30 minutes',
    ttlMs: 5000,
  })
  assert.equal(specs.length, 1)
  assert.equal(specs[0].description, 'watching build progress for 30 minutes')
  assert.equal(specs[0].kind, 'monitor')

  const target = s.jobs.records.get(targetId)
  s.jobs.emit({ type: 'detached', job: s.jobs.view(target) })
  await new Promise((resolve) => setImmediate(resolve))
  // A detached event must not settle or crash the watcher.
  assert.equal(s.monitors.stats().monitors, 1)

  resolveDone({ status: 'completed' })
  const closed = await s.waitEvent((entry) => entry.event === 'monitor-finalized' && entry.monitorId === started.monitor_id)
  assert.equal(closed.status, 'closed')
  await s.monitors.dispose()
})

test('monitor omits description on the job spec when none is supplied', async () => {
  const s = setup()
  s.jobs.attachController('test')
  let resolveDone
  const targetId = s.jobs.start({ kind: 'bash', label: 'x', owner: 'a', run: () => ({ cancel: () => {}, done: new Promise((resolve) => { resolveDone = resolve }) }) })
  const specs = []
  const originalStart = s.jobs.start.bind(s.jobs)
  s.jobs.start = (spec) => { specs.push(spec); return originalStart(spec) }
  const started = await s.monitors.start({ agent: s.agent, source: { type: 'job', jobId: targetId }, ttlMs: 5000 })
  assert.equal('description' in specs[0], false)
  resolveDone({ status: 'completed' })
  await s.waitEvent((entry) => entry.event === 'monitor-finalized' && entry.monitorId === started.monitor_id)
  await s.monitors.dispose()
})
