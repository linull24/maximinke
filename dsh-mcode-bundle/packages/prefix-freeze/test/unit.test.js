import test from 'node:test'
import assert from 'node:assert/strict'
import { clonePresentation, FrozenTurnSnapshotStore } from '../src/store.js'
import {
  apply,
  applyToolRestriction,
  buildRestrictAllow,
  parseRestrictScopeError,
  parseUnknownGlobalTools,
} from '../index.js'

test('snapshot store releases replaced snapshots once and clears on dispose', () => {
  const store = new FrozenTurnSnapshotStore()
  let releases = 0
  const first = { turn: 1, release() { releases += 1 } }
  const second = { turn: 2, release() { releases += 1 } }
  store.set('s1', first)
  assert.equal(store.size, 1)
  store.set('s1', second)
  assert.equal(releases, 1)
  assert.equal(store.get('s1'), second)
  store.release('s1')
  assert.equal(releases, 2)
  assert.equal(store.size, 0)
  store.set('s1', { turn: 3, release() { releases += 1 } })
  store.set('s2', { turn: 4, release() { releases += 1 } })
  store.clear()
  assert.equal(releases, 4)
  assert.equal(store.size, 0)
})

test('clonePresentation isolates sections, contexts and variables', () => {
  const original = {
    sections: [{ name: 'a', text: 'one' }],
    contexts: [{ name: 'c', text: 'ctx' }],
    variables: { model: 'fixture' },
  }
  const clone = clonePresentation(original)
  assert.deepEqual(clone, original)
  original.sections[0].text = 'changed'
  original.variables.model = 'other'
  assert.equal(clone.sections[0].text, 'one')
  assert.equal(clone.variables.model, 'fixture')
})

test('restrict allow mask drops reserved run_code and reports filtered inherited names with known set', () => {
  assert.deepEqual(buildRestrictAllow(['run_code', 'read', 'run_code', 'ask_user_question', '', 'read']),
    ['read', 'ask_user_question'])
  const error = new Error('tools.restrict() names unknown global tools "ask_user_question", "mcp_x"; known global tools: bash, read')
  assert.deepEqual(parseUnknownGlobalTools(error), ['ask_user_question', 'mcp_x'])
  assert.deepEqual(parseRestrictScopeError(error), {
    filteredNames: ['ask_user_question', 'mcp_x'],
    knownNames: ['bash', 'read'],
  })
  const inheritedError = new Error('tools.restrict() names unknown inherited tools "cua_run_code"; known inherited tools: bash, read')
  assert.deepEqual(parseUnknownGlobalTools(inheritedError), ['cua_run_code'])
  assert.deepEqual(parseRestrictScopeError(inheritedError), {
    filteredNames: ['cua_run_code'],
    knownNames: ['bash', 'read'],
  })
  assert.deepEqual(parseUnknownGlobalTools(new Error('Cannot name reserved run_code')), [])
  assert.equal(parseRestrictScopeError(new Error('Cannot name reserved run_code')), undefined)

  // dsh 0.4 wording reports the removals and the known inherited set explicitly.
  const calls = []
  const agentTools = {
    restrict(filter) {
      calls.push([...filter.allow])
      const known = new Set(['bash', 'read'])
      const rejected = filter.allow.filter((name) => !known.has(name))
      if (rejected.length > 0) {
        throw new Error('tools.restrict() names unknown inherited tool'
          + (rejected.length > 1 ? 's' : '') + ' ' + rejected.map((name) => '"' + name + '"').join(', ')
          + '; known inherited tools: bash, read')
      }
      return () => {}
    },
  }
  const result = applyToolRestriction(agentTools, ['run_code', 'bash', 'ask_user_question', 'read'])
  assert.deepEqual(calls, [['bash', 'ask_user_question', 'read'], ['bash', 'read']])
  assert.deepEqual(result.allow, ['bash', 'read'])
  assert.equal(result.filtered, true)
  assert.deepEqual(result.scopeError, { removed: ['ask_user_question'], known: ['bash', 'read'] })
  assert.equal(result.error, undefined)
})

test('prefix freeze allows the inherited tools.names(agent).restrictable universe under a PTC host view', async () => {
  const hostTopLevel = [
    { name: 'run_code', description: 'PTC transport', parameters: {} },
    { name: 'ask_user_question', description: 'Top-level control', parameters: {} },
  ]
  const inherited = new Set(['ask_user_question', 'bash', 'read', 'bunny_task_get'])
  let restrictedAllow
  let restrictionActive = false
  const agentTools = {
    getAll() { return hostTopLevel },
    names(scope) {
      assert.equal(scope, agent)
      return { restrictable: inherited, known: new Set([...inherited, 'cua_run_code']) }
    },
    restrict(filter) {
      const unknown = filter.allow.filter((name) => !inherited.has(name))
      if (unknown.length > 0) {
        throw new Error('tools.restrict() names unknown inherited tool'
          + (unknown.length > 1 ? 's' : '') + ' ' + unknown.map((name) => '"' + name + '"').join(', ')
          + '; known inherited tools: ' + [...inherited].sort().join(', '))
      }
      restrictedAllow = [...filter.allow]
      restrictionActive = true
      return () => { restrictionActive = false }
    },
  }
  const listeners = new Map()
  const toolsApi = { getAll() { return hostTopLevel }, names: agentTools.names }
  const ctx = {
    get(name) {
      if (name === 'tools') return toolsApi
      if (name === 'systemPrompt') {
        return { async assemble() { return { sections: [], contexts: [], variables: {} } } }
      }
      return undefined
    },
    provide() { return () => {} },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    effect(generatorFunction) {
      const generator = generatorFunction()
      const disposers = []
      let step = generator.next()
      while (!step.done) { if (typeof step.value === 'function') disposers.push(step.value); step = generator.next() }
      return () => { while (disposers.length > 0) disposers.pop()() }
    },
  }
  const session = { id: 'session-ptc', snapshotEvents: () => [], requestHeader: () => undefined }
  const agent = { session, ctx: { tools: agentTools } }
  apply(ctx, { enabled: true })
  const preStep = [...listeners.get('agent/pre-step')][0]
  await preStep({ agent, turn: 1, step: 1, signal: { aborted: false }, modelSelection: { provider: 'p', model: 'm' } }, async () => undefined)
  assert.equal(restrictionActive, true)
  assert.deepEqual([...restrictedAllow].sort(), [...inherited].sort())
  assert.ok(restrictedAllow.includes('bunny_task_get'))
  assert.ok(!restrictedAllow.includes('run_code'))
})

test('prefix freeze stays session/segment scoped, applies a real restriction and clears at boundaries', async () => {
  const listeners = new Map()
  const services = new Map()
  const effects = []
  const definitions = [
    { name: 'run_code', description: 'PTC transport', parameters: {} },
    { name: 'ask_user_question', description: 'Top-level control', parameters: {} },
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
    { name: 'bash', description: 'Shell', parameters: { type: 'object', properties: {} } },
  ]
  const knownGlobalTools = new Set(['read', 'bash'])
  const restrictCalls = []
  let restrictionDisposals = 0
  let activeRestriction = false
  const agentTools = {
    restrict(filter) {
      restrictCalls.push([...filter.allow])
      const allow = filter.allow ?? []
      if (allow.includes('run_code')) {
        throw new Error('tools.restrict() cannot name reserved PTC mode presentation transport "run_code"; restrict end-capability tools instead')
      }
      const unknown = allow.filter((name) => !knownGlobalTools.has(name))
      if (unknown.length > 0) {
        throw new Error('tools.restrict() names unknown global tool' + (unknown.length > 1 ? 's' : '') + ' '
          + unknown.map((name) => '"' + name + '"').join(', ') + '; known global tools: bash, read')
      }
      activeRestriction = true
      return () => {
        restrictionDisposals += 1
        activeRestriction = false
      }
    },
  }
  const toolsApi = {
    getAll() { return definitions },
    definitions() { return definitions },
    schemas() { return definitions },
  }
  const assembleContexts = []
  const systemPrompt = {
    async assemble(context) {
      assembleContexts.push(context)
      return { sections: [{ name: 'base', text: 'frozen prompt' }], contexts: [], variables: {} }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'tools') return toolsApi
      if (name === 'systemPrompt') return systemPrompt
      if (name === 'agents') return undefined
      return services.get(name)
    },
    provide(name, service) {
      services.set(name, service)
      return () => { services.delete(name) }
    },
    on(event, listener) {
      const set = listeners.get(event) ?? new Set()
      set.add(listener)
      listeners.set(event, set)
      return () => set.delete(listener)
    },
    effect(generatorFunction) {
      const generator = generatorFunction()
      const disposers = []
      let step = generator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = generator.next()
      }
      const dispose = () => {
        while (disposers.length > 0) disposers.pop()()
      }
      effects.push(dispose)
      return dispose
    },
  }

  const preStep = []
  const sessionEvents = []
  const session = {
    id: 'session-prefix',
    snapshotEvents: () => sessionEvents,
    requestHeader: () => ({ config: { provider: 'p', model: 'm1' } }),
  }
  const agent = { session, ctx: { tools: agentTools } }
  const signal = { aborted: false }

  apply(ctx, { enabled: true })
  const service = services.get('prefixFreeze')
  assert.ok(service)
  const preStepListener = [...listeners.get('agent/pre-step')][0]
  const assembleListener = [...listeners.get('system-prompt/assemble')][0]
  const eventListener = [...listeners.get('session/event')][0]
  const disposedListener = [...listeners.get('session/disposed')][0]

  await preStepListener({ agent, turn: 1, step: 1, signal, modelSelection: { provider: 'p', model: 'm1' } }, async () => undefined)
  assert.equal(service.snapshotCount, 1)
  assert.equal(activeRestriction, true, 'official tools.restrict must be active')
  assert.deepEqual(restrictCalls[0], ['ask_user_question', 'read', 'bash'], 'run_code is never in the allow list')
  assert.deepEqual(restrictCalls[1], ['read', 'bash'], 'scope-local unknown global names are filtered on retry')
  assert.equal(service.getSnapshot('session-prefix').modelKey, 'p/m1')
  assert.equal(service.getSnapshot('session-prefix').restrictError, undefined)
  // dsh 0.4 AssembleContext carries the step's captured modelSelection and agent.
  assert.equal(assembleContexts[0].agent, agent)
  assert.equal(assembleContexts[0].session, session)
  assert.deepEqual(assembleContexts[0].modelSelection, { provider: 'p', model: 'm1' })

  // A new Turn in the same segment keeps the same snapshot and restriction.
  sessionEvents.push({ seq: 1, type: 'turn/start', data: {} })
  eventListener(session, { type: 'turn/start', data: {} })
  assert.equal(service.snapshotCount, 1)
  let nextCalls = 0
  const secondAssembly = await assembleListener({}, { session, agent }, async () => {
    nextCalls += 1
    return { sections: [{ name: 'changed', text: 'changed prompt' }], contexts: [], variables: {} }
  })
  assert.equal(nextCalls, 0, 'frozen presentation is served without re-running downstream assembly')
  assert.equal(secondAssembly.sections[0].text, 'frozen prompt')
  await preStepListener({ agent, turn: 2, step: 1, signal, modelSelection: { provider: 'p', model: 'm1' } }, async () => undefined)
  assert.equal(service.snapshotCount, 1)
  assert.equal(restrictCalls.length, 2, 'no new restriction is created on the next turn')

  // Model change refreshes the segment snapshot and releases the old restriction.
  await preStepListener({ agent, turn: 3, step: 1, signal, modelSelection: { provider: 'p', model: 'm2' } }, async () => undefined)
  assert.equal(restrictionDisposals, 1)
  assert.equal(restrictCalls.length, 4)
  assert.equal(service.getSnapshot('session-prefix').modelKey, 'p/m2')

  // A committed compaction ends the segment; a failed compaction does not.
  eventListener(session, { type: 'compaction/end', data: { error: 'failed' } })
  assert.equal(service.snapshotCount, 1)
  eventListener(session, { type: 'compaction/end', data: {} })
  assert.equal(service.snapshotCount, 0)
  assert.equal(restrictionDisposals, 2)
  await preStepListener({ agent, turn: 4, step: 1, signal, modelSelection: { provider: 'p', model: 'm2' } }, async () => undefined)
  assert.equal(service.snapshotCount, 1)
  assert.equal(restrictCalls.length, 6)

  // Branch/seed boundary and session disposal clear state and release restriction.
  eventListener(session, { type: 'session/end-seed', data: {} })
  assert.equal(service.snapshotCount, 0)
  await preStepListener({ agent, turn: 5, step: 1, signal, modelSelection: { provider: 'p', model: 'm2' } }, async () => undefined)
  assert.equal(service.snapshotCount, 1)
  disposedListener(session)
  assert.equal(service.snapshotCount, 0)
  assert.equal(service.sessionIds().length, 0)
  assert.equal(activeRestriction, false)
  assert.equal(service.getSnapshot('session-prefix'), undefined)

  effects.at(-1)()
  assert.equal(services.has('prefixFreeze'), false)
  assert.equal(preStep.length, 0)
})
