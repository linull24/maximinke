import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAsyncPlugin, normalizeConfig } from '../src/plugin.js'
import { createFakeAgent, createFakeCtx, createFakeSession, FakeAgents, FakeJobs } from './helpers.js'

function parseProbe(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('normalizeConfig applies defaults and rejects invalid ranges', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.waitDefaultTimeoutMs, 300000)
  assert.equal(defaults.waitMinTimeoutMs, 1000)
  assert.equal(defaults.waitMaxTimeoutMs, 3600000)
  assert.equal(defaults.monitorDefaultTtlMs, 1800000)
  assert.equal(defaults.monitorMaxTtlMs, 1800000)
  assert.equal(defaults.wakeMaxConsecutiveWakes, 5)
  assert.equal(defaults.enabled, true)
  assert.throws(() => normalizeConfig({ waitDefaultTimeoutMs: 500 }), /within the configured wait range/)
  assert.throws(() => normalizeConfig({ waitMinTimeoutMs: 5000, waitMaxTimeoutMs: 1000 }), /must not exceed/)
  assert.throws(() => normalizeConfig({ monitorDefaultTtlMs: 2000000, monitorMaxTtlMs: 1000 }), /must not exceed/)
  assert.throws(() => normalizeConfig({ wakeMaxConsecutiveWakes: -1 }), /non-negative integer/)
})

test('plugin provides services/tools reversibly, disposes once, and cancels pending waits on unload', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'async-plugin-'))
  const probeFile = join(dir, 'probe.jsonl')
  try {
    const agent = createFakeAgent({ id: 'a', status: 'running' })
    const agents = new FakeAgents([agent])
    const jobs = new FakeJobs()
    const registeredTools = []
    const tools = {
      register(definition) {
        registeredTools.push(definition)
        return () => {
          const index = registeredTools.indexOf(definition)
          if (index >= 0) registeredTools.splice(index, 1)
        }
      },
    }
    let registeredProjection
    let projectionDisposed = 0
    const sessionProjections = {
      register(definition) {
        registeredProjection = definition
        return {
          stateOf(session) {
            let state = definition.init({ id: session.id }, 0)
            for (const event of session.snapshotEvents()) state = definition.apply(state, event)
            return state
          },
          async dispose() {
            projectionDisposed += 1
          },
        }
      },
    }
    let messageCounter = 0
    const records = []
    const plugin = createAsyncPlugin({
      defineTool: (definition) => ({ ...definition }),
      createUserMessage: (input) => ({
        id: 'msg-' + String(++messageCounter),
        role: 'user',
        content: input.content,
        source: input.source,
      }),
      appendPluginRecord: (session, type, data) => {
        const seq = session.events.length
        session.events.push({ type, seq, time: Date.now(), data, ignorable: true })
        records.push({ sessionId: session.id, type, data })
        return seq
      },
    })
    const ctx = createFakeCtx({ agents, jobs, tools, sessionProjections })
    await plugin.apply(ctx, { probeFile, wakeMaxConsecutiveWakes: 2 })

    const asyncService = ctx.get('asyncRuntime')
    assert.ok(asyncService)
    assert.equal(ctx.get('waitRuntime'), asyncService.wait)
    assert.equal(ctx.get('monitorRuntime'), asyncService.monitors)
    assert.equal(ctx.get('wakeRuntime'), asyncService.wake)
    assert.deepEqual(registeredTools.map((definition) => definition.name), ['wait', 'monitor', 'monitor_cancel'])
    for (const forbidden of ['wait_agent', 'job_output', 'send_message', 'run_code']) {
      assert.equal(registeredTools.some((definition) => definition.name === forbidden), false)
    }
    assert.equal(registeredProjection.key, 'async')
    assert.equal(registeredProjection.stateVersion, 2)
    assert.ok(ctx.consumedListeners() >= 4)
    const applied = parseProbe(probeFile)
    assert.deepEqual(applied.map((entry) => entry.event), ['apply'])

    const waitTool = registeredTools.find((definition) => definition.name === 'wait')
    assert.ok(waitTool.parameters.job_id)
    assert.ok(waitTool.parameters.monitor_id)
    jobs.records.set('job-1', {
      id: 'job-1',
      kind: 'bash',
      label: 'alias target',
      owner: 'a',
      status: 'completed',
      startedAt: 1,
      finishedAt: 2,
      waiters: new Set(),
    })
    const aliasResult = await waitTool.execute(
      { kind: 'job', job_id: 'job-1', timeout_ms: 1500 },
      { agent, signal: new AbortController().signal, callId: 'call-alias', rootCallId: 'call-alias' },
    )
    assert.equal(aliasResult.status, 'job-settled')
    assert.equal(aliasResult.target, 'job-1')
    assert.equal(aliasResult.job_status, 'completed')
    const pending = waitTool.execute(
      { kind: 'inbox', timeout_ms: 60000 },
      { agent, signal: new AbortController().signal, callId: 'call-1', rootCallId: 'call-1' },
    )
    assert.equal(asyncService.wait.stats().activeWaits, 1)
    const beforeProbe = parseProbe(probeFile)
    assert.ok(beforeProbe.some((entry) => entry.event === 'wait-start' && entry.kind === 'inbox'))

    const dispose = ctx.effects[0].dispose
    await dispose()
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'WAIT_CANCELLED')
      assert.match(error.message, /plugin was unloaded/)
      return true
    })
    assert.equal(ctx.get('asyncRuntime'), undefined)
    assert.equal(ctx.get('waitRuntime'), undefined)
    assert.equal(ctx.get('monitorRuntime'), undefined)
    assert.equal(ctx.get('wakeRuntime'), undefined)
    assert.equal(registeredTools.length, 0)
    assert.equal(ctx.consumedListeners(), 0)
    assert.equal(asyncService.wait.stats().activeWaits, 0)
    assert.equal(asyncService.wait.stats().edges, 0)
    assert.equal(asyncService.wait.stats().activeTimers, 0)
    assert.equal(asyncService.monitors.stats().monitors, 0)
    assert.equal(projectionDisposed, 1)

    const afterProbe = parseProbe(probeFile)
    const disposesBefore = afterProbe.filter((entry) => entry.event === 'dispose').length
    assert.equal(disposesBefore, 1)
    const disposeEntry = afterProbe.find((entry) => entry.event === 'dispose')
    assert.equal(disposeEntry.after.wait.activeWaits, 0)
    assert.equal(disposeEntry.after.wait.edges, 0)
    assert.equal(disposeEntry.after.wait.activeTimers, 0)
    assert.equal(disposeEntry.after.monitors.monitors, 0)
    assert.equal(disposeEntry.after.monitors.childProcesses, 0)
    assert.equal(disposeEntry.after.monitors.timers, 0)
    assert.equal(disposeEntry.after.wake.dedupeEntries, 0)

    // Repeated dispose is a no-op: one probe line, no extra state changes.
    await dispose()
    await dispose()
    const secondProbe = parseProbe(probeFile)
    assert.equal(secondProbe.filter((entry) => entry.event === 'dispose').length, 1)
    assert.equal(projectionDisposed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('disabled plugin exposes services without registering tools or listeners', async () => {
  const registeredTools = []
  const tools = {
    register(definition) {
      registeredTools.push(definition)
      return () => {}
    },
  }
  const sessionProjections = {
    register(definition) {
      return { stateOf: () => definition.init({ id: 's' }, 0), dispose: async () => {} }
    },
  }
  const plugin = createAsyncPlugin({
    defineTool: (definition) => ({ ...definition }),
    createUserMessage: (input) => ({ id: 'm', role: 'user', ...input }),
    appendPluginRecord: () => 0,
  })
  const ctx = createFakeCtx({ tools, sessionProjections, agents: new FakeAgents([]), jobs: new FakeJobs() })
  await plugin.apply(ctx, { enabled: false })
  assert.ok(ctx.get('asyncRuntime'))
  assert.equal(registeredTools.length, 0)
  assert.equal(ctx.consumedListeners(), 0)
  await ctx.effects[0].dispose()
  assert.equal(ctx.get('asyncRuntime'), undefined)
})
