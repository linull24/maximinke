import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply, createRepeatCallGuard, normalizeConfig } from '../index.js'
import {
  canonicalToolArguments,
  stableStringify,
  toolCallSignature,
} from '../src/guard.js'

function createFakeCtx() {
  const listeners = new Map()
  const effectDisposers = []
  const emit = (name, ...args) => {
    const entries = listeners.get(name)
    if (entries === undefined) return
    for (const entry of [...entries]) entry.fn(...args)
  }
  const ctx = {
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
        for (let index = owned.length - 1; index >= 0; index -= 1) await owned[index]()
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
      const entries = [...(listeners.get('tools/pre-execute') ?? [])].map((entry) => entry.fn)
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
  }
  return ctx
}

function agentOf(id, sessionId) {
  return { id, session: { id: sessionId } }
}

function rootExec({ name, args, agent, callId = 'call-1' }) {
  return { callId, name, arguments: args, agent, toolStep: {} }
}

function nestedExec({ name, args, agent, callId = 'ptc-call-1' }) {
  return { callId, name, arguments: args, agent }
}

test('config defaults enable the guard with maxRepeats 2 and session scope', () => {
  assert.deepEqual(normalizeConfig({}), {
    enabled: true,
    maxRepeats: 2,
    scope: 'session',
    probeFile: '',
  })
  assert.deepEqual(normalizeConfig({ enabled: false, maxRepeats: 1, scope: 'agent', probeFile: '/tmp/probe.jsonl' }), {
    enabled: false,
    maxRepeats: 1,
    scope: 'agent',
    probeFile: '/tmp/probe.jsonl',
  })
  assert.equal(normalizeConfig({ maxRepeats: 0 }).maxRepeats, 2)
  assert.equal(normalizeConfig({ maxRepeats: '3' }).maxRepeats, 2)
  assert.equal(normalizeConfig({ scope: 'global' }).scope, 'session')
})

test('stable serialization is key-order independent and survives bash/run_code canonicalization', () => {
  assert.equal(stableStringify({ b: 1, a: { d: 2, c: 3 } }), stableStringify({ a: { c: 3, d: 2 }, b: 1 }))
  assert.notEqual(stableStringify([1, 2]), stableStringify([2, 1]))
  assert.deepEqual(canonicalToolArguments('bash', { command: 'curl status', description: 'check' }), { command: 'curl status' })
  assert.deepEqual(canonicalToolArguments('run_code', { code: 'return 1', description: 'sum' }), { code: 'return 1' })
  assert.equal(
    toolCallSignature({ name: 'bash', arguments: { command: 'curl status', description: 'a', timeoutMs: 1000 } }),
    toolCallSignature({ name: 'bash', arguments: { timeoutMs: 2000, description: 'b', command: 'curl status', workdir: '/tmp' } }),
  )
  assert.equal(
    toolCallSignature({ name: 'run_code', arguments: { code: 'return 1', description: 'first' } }),
    toolCallSignature({ name: 'run_code', arguments: { description: 'second', code: 'return 1' } }),
  )
  assert.notEqual(
    toolCallSignature({ name: 'bash', arguments: { command: 'curl status' } }),
    toolCallSignature({ name: 'bash', arguments: { command: 'curl other' } }),
  )
  assert.equal(
    toolCallSignature({ name: 'read', arguments: { path: 'a', limit: 2, offset: 1 } }),
    toolCallSignature({ name: 'read', arguments: { offset: 1, path: 'a', limit: 2 } }),
  )
})

test('first two identical calls pass, third and later are denied before execution', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  const agent = agentOf('agent-1', 'session-1')
  let executions = 0
  const terminal = async () => {
    executions += 1
    return { kind: 'allow' }
  }
  const first = rootExec({
    name: 'bash',
    args: { command: 'curl -s http://127.0.0.1:53106/health', description: 'check web' },
    agent,
  })
  assert.equal((await ctx.runPreExecute(first, terminal)).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...first, callId: 'call-2' }, terminal)).kind, 'allow')
  const third = await ctx.runPreExecute({
    ...first,
    callId: 'call-3',
    arguments: { description: 'check again', command: 'curl -s http://127.0.0.1:53106/health' },
  }, terminal)
  assert.equal(third.kind, 'deny')
  assert.match(third.reason, /重复轮询/)
  assert.match(third.reason, /拒绝/)
  assert.match(third.reason, /事件等待/)
  assert.match(third.reason, /不同命令/)
  assert.match(third.reason, /推进实际工作/)
  assert.match(third.reason, /不要|请勿原样重试/)
  assert.deepEqual(third.info, { name: 'RepeatCallGuardError', code: 'DUPLICATE_TOOL_CALL_REJECTED' })
  assert.equal((await ctx.runPreExecute({ ...first, callId: 'call-4' }, terminal)).kind, 'deny')
  assert.equal(executions, 2)
  await ctx.disposeAll()
})

test('different tool or different arguments resets the consecutive count', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  const agent = agentOf('agent-2', 'session-2')
  const run = async (exec) => ctx.runPreExecute(exec)
  const bashA = rootExec({ name: 'bash', args: { command: 'git status' }, agent })
  const bashB = rootExec({ name: 'bash', args: { command: 'git diff' }, agent })
  const read = rootExec({ name: 'read', args: { path: 'README.md' }, agent })
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(bashB)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(read)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'allow')
  assert.equal((await run(bashA)).kind, 'deny')
  await ctx.disposeAll()
})

test('maxRepeats is configurable per mount', async () => {
  const ctx = createFakeCtx()
  apply(ctx, { maxRepeats: 1 })
  const agent = agentOf('agent-3', 'session-3')
  const call = rootExec({ name: 'bash', args: { command: 'date' }, agent })
  assert.equal((await ctx.runPreExecute(call)).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...call, callId: 'call-2' })).kind, 'deny')
  await ctx.disposeAll()
})

test('nested PTC calls and top-level calls use separate consecutive chains', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  const agent = agentOf('agent-4', 'session-4')
  let executions = 0
  const terminal = async () => {
    executions += 1
    return { kind: 'allow' }
  }
  const root = rootExec({
    name: 'run_code',
    args: { code: 'await tools.bash({ command: "curl status" })', description: 'poll once' },
    agent,
    callId: 'root-1',
  })
  const nested = nestedExec({
    name: 'bash',
    args: { command: 'curl status', description: 'nested poll' },
    agent,
    callId: 'ptc-1',
  })
  assert.equal((await ctx.runPreExecute(root, terminal)).kind, 'allow')
  assert.equal((await ctx.runPreExecute(nested, terminal)).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...root, callId: 'root-2' }, terminal)).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...nested, callId: 'ptc-2' }, terminal)).kind, 'allow')
  const deniedRoot = await ctx.runPreExecute({ ...root, callId: 'root-3' }, terminal)
  assert.equal(deniedRoot.kind, 'deny')
  assert.match(deniedRoot.reason, /run_code/)
  const deniedNested = await ctx.runPreExecute({ ...nested, callId: 'ptc-3' }, terminal)
  assert.equal(deniedNested.kind, 'deny')
  assert.match(deniedNested.reason, /run_code 内联调用/)
  assert.equal(executions, 4)
  await ctx.disposeAll()
})

test('PTC inline native tool repeated three times in one program is denied on the third call', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  const agent = agentOf('agent-5', 'session-5')
  const call = nestedExec({ name: 'bash', args: { command: 'sleep 1; curl status' }, agent, callId: 'ptc-x-1' })
  assert.equal((await ctx.runPreExecute(call)).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...call, callId: 'ptc-x-2' })).kind, 'allow')
  assert.equal((await ctx.runPreExecute({ ...call, callId: 'ptc-x-3' })).kind, 'deny')
  await ctx.disposeAll()
})

test('state is isolated per session and released on session and agent dispose', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  const agentA = agentOf('agent-a', 'session-a')
  const agentB = agentOf('agent-b', 'session-b')
  const call = { name: 'bash', arguments: { command: 'curl status' } }
  const run = async (agent) => ctx.runPreExecute(rootExec({ ...call, agent }))
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentB)).kind, 'allow')
  assert.equal((await run(agentB)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'deny')
  assert.equal((await run(agentB)).kind, 'deny')

  ctx.emit('session/disposed', { id: 'session-a' })
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'deny')

  ctx.emit('agent/disposed', { agent: agentB })
  assert.equal((await run(agentB)).kind, 'allow')
  assert.equal((await run(agentB)).kind, 'allow')
  await ctx.disposeAll()
})

test('scope agent isolates two agents sharing one session', async () => {
  const ctx = createFakeCtx()
  apply(ctx, { scope: 'agent' })
  const sharedSession = { id: 'shared-session' }
  const agentA = { id: 'agent-a', session: sharedSession }
  const agentB = { id: 'agent-b', session: sharedSession }
  const call = { name: 'bash', arguments: { command: 'curl status' } }
  const run = async (agent) => ctx.runPreExecute(rootExec({ ...call, agent }))
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'allow')
  assert.equal((await run(agentB)).kind, 'allow')
  assert.equal((await run(agentB)).kind, 'allow')
  assert.equal((await run(agentA)).kind, 'deny')
  ctx.emit('session/disposed', sharedSession)
  assert.equal((await run(agentA)).kind, 'allow')
  await ctx.disposeAll()
})

test('guard coexists with other pre-execute hooks and does not replace them', async () => {
  const ctx = createFakeCtx()
  apply(ctx)
  assert.equal(ctx.listenerCount(), 3)
  const seen = []
  ctx.on('tools/pre-execute', (exec, next) => {
    seen.push(exec.name)
    if (exec.name === 'blocked_tool') return { kind: 'deny', reason: 'other hook denial' }
    return next()
  }, { prepend: true })
  assert.equal(ctx.listenerCount(), 4)
  const agent = agentOf('agent-c', 'session-c')
  assert.equal((await ctx.runPreExecute(rootExec({ name: 'read', args: { path: 'a' }, agent }))).kind, 'allow')
  const deniedByOther = await ctx.runPreExecute(rootExec({ name: 'blocked_tool', args: {}, agent }))
  assert.equal(deniedByOther.kind, 'deny')
  assert.equal(deniedByOther.reason, 'other hook denial')

  await ctx.disposeAll()
  assert.equal(ctx.listenerCount(), 1)
})

test('disabled config registers no hook and allows every call', async () => {
  const ctx = createFakeCtx()
  apply(ctx, { enabled: false })
  assert.equal(ctx.listenerCount(), 0)
  const agent = agentOf('agent-d', 'session-d')
  const call = rootExec({ name: 'bash', args: { command: 'date' }, agent })
  for (let index = 0; index < 4; index += 1) {
    assert.equal((await ctx.runPreExecute({ ...call, callId: 'call-' + String(index) })).kind, 'allow')
  }
  await ctx.disposeAll()
})

test('pure guard clear returns state count and plugin source has no polling timers', () => {
  const guard = createRepeatCallGuard({ maxRepeats: 2, scope: 'session' })
  const exec = rootExec({ name: 'bash', args: { command: 'date' }, agent: agentOf('a', 's') })
  guard.observe(exec)
  guard.observe(exec)
  assert.equal(guard.size(), 1)
  assert.equal(guard.clear(), 1)
  assert.equal(guard.size(), 0)
  const source = readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    + '\n' + readFileSync(new URL('../src/guard.js', import.meta.url), 'utf8')
  assert.equal(/\bsetInterval\b|\bsetTimeout\b/.test(source), false)
})
