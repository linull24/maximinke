import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CLEAR_COMMAND_NAME,
  clearResultPayload,
  createBunnyClearRegistrar,
  createClearCommandDefinition,
  isBunnySessionAgent,
} from '../src/clear.js'
import { PROJECT_BUNNY_PRESET, ProjectBunnyStore } from '../src/projects.js'

function fakePresetCtx() {
  return {
    get(name) {
      if (name !== 'agentPresets') return undefined
      return {
        composedPreset(actx) { return actx?.composed },
        presetForSession(session) { return session?.recorded },
      }
    },
  }
}

function fakeAgent(id, preset = 'bunny', headerOver = {}) {
  const calls = { registered: [], disposed: 0 }
  const state = { defs: new Map() }
  const ctx = {
    composed: preset,
    inject(deps, callback) {
      assert.deepEqual(deps, ['commands'])
      const commandCtx = {
        get(name) {
          if (name !== 'commands') return undefined
          return {
            register(definition) {
              calls.registered.push(definition.name)
              state.defs.set(definition.name, definition)
              return () => { state.defs.delete(definition.name) }
            },
          }
        },
      }
      callback(commandCtx)
      return {
        dispose() {
          calls.disposed += 1
          state.defs.clear()
        },
      }
    },
  }
  const session = {
    id,
    recorded: preset,
    header: {
      ...(preset === PROJECT_BUNNY_PRESET ? { agentPreset: PROJECT_BUNNY_PRESET } : {}),
      cwd: '/ws',
      ...headerOver,
    },
  }
  return { id, ctx, session, defs: state.defs, calls }
}

function fakeHostCtx() {
  const listeners = new Map()
  const presetCtx = fakePresetCtx()
  return {
    get(name) { return name === 'agentPresets' ? presetCtx.get(name) : undefined },
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => { listeners.get(name)?.delete(listener) }
    },
    emit(name, ...args) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
    },
    listenerCount() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
}

test('clear command is gated to Bunny root sessions only', () => {
  const ctx = fakePresetCtx()
  const bunny = fakeAgent('bunny-1', 'bunny')
  const ordinary = fakeAgent('normal-1', 'default')
  const switchedAway = fakeAgent('switched-1', 'default', { agentPreset: 'bunny' })
  switchedAway.session.recorded = 'bunny'
  const child = fakeAgent('child-1', 'bunny', { origin: 'subagent' })
  assert.equal(isBunnySessionAgent(ctx, bunny), true)
  assert.equal(isBunnySessionAgent(ctx, ordinary), false)
  assert.equal(isBunnySessionAgent(ctx, switchedAway), false)
  assert.equal(isBunnySessionAgent(ctx, child), false)
  // Header fallback when no preset service is composed.
  const fallbackHeader = { session: { header: { agentPreset: 'bunny' } }, ctx: {} }
  const fallbackNormal = { session: { header: { agentPreset: 'default' } }, ctx: {} }
  assert.equal(isBunnySessionAgent({ get: () => undefined }, fallbackHeader), true)
  assert.equal(isBunnySessionAgent({ get: () => undefined }, fallbackNormal), false)
})

test('scoped /clear registrar registers only Bunny agents and withdraws on unload or preset change', async () => {
  const ctx = fakeHostCtx()
  const bunny = fakeAgent('bunny-a', 'bunny')
  const ordinary = fakeAgent('normal-a', 'default')
  const child = fakeAgent('child-a', 'bunny', { origin: 'subagent' })
  const agentList = [bunny, ordinary, child]
  const agents = {
    list: () => agentList,
    get: (id) => agentList.find((agent) => agent.id === id),
  }
  const definition = { name: CLEAR_COMMAND_NAME, description: '归档当前会话并新建干净会话', handler: () => ({ kind: 'success' }) }
  const registrar = createBunnyClearRegistrar({ ctx, agents, definition, probe: () => {} })
  assert.equal(registrar.count(), 1)
  assert.deepEqual(registrar.sessionIds(), ['bunny-a'])
  assert.equal(bunny.defs.has(CLEAR_COMMAND_NAME), true)
  assert.equal(ordinary.defs.has(CLEAR_COMMAND_NAME), false)
  assert.equal(child.defs.has(CLEAR_COMMAND_NAME), false)

  // Newly created Bunny agent receives an exact agent-scoped command.
  const later = fakeAgent('bunny-b', 'bunny')
  agentList.push(later)
  ctx.emit('agent/created', { agent: later })
  assert.equal(later.defs.has(CLEAR_COMMAND_NAME), true)
  assert.equal(registrar.count(), 2)

  // A blank ordinary session switching to the bunny preset gains /clear.
  ordinary.ctx.composed = 'bunny'
  ordinary.session.recorded = 'bunny'
  ctx.emit('agent-preset/selected', ordinary.id, 'bunny')
  assert.equal(ordinary.defs.has(CLEAR_COMMAND_NAME), true)
  assert.equal(registrar.count(), 3)
  // Switching away withdraws it from that agent only.
  ordinary.ctx.composed = 'default'
  ordinary.session.recorded = 'default'
  ctx.emit('agent-preset/selected', ordinary.id, 'default')
  await Promise.resolve()
  assert.equal(ordinary.defs.has(CLEAR_COMMAND_NAME), false)
  assert.equal(registrar.count(), 2)

  // Agent disposal and plugin unload withdraw registrations and listeners.
  ctx.emit('agent/disposed', { agent: later })
  await Promise.resolve()
  assert.equal(later.defs.has(CLEAR_COMMAND_NAME), false)
  assert.equal(bunny.defs.has(CLEAR_COMMAND_NAME), true)
  await registrar.dispose()
  assert.equal(bunny.defs.has(CLEAR_COMMAND_NAME), false)
  assert.equal(registrar.count(), 0)
  assert.equal(ctx.listenerCount(), 0)
})

test('clear handler rejects non-Bunny sessions and arguments, and returns the new session payload', async () => {
  let cleared = 0
  const definition = createClearCommandDefinition({
    isBunny: (agent) => isBunnySessionAgent(fakePresetCtx(), agent),
    clearSession: async (_agent, sessionId) => {
      cleared += 1
      return { archivedSessionId: sessionId, sessionId: 'new-session', workspaceId: 'ws-1', warnings: [] }
    },
  })
  const ordinary = fakeAgent('normal-b', 'default')
  const denied = await definition.handler({ agent: ordinary, rawInput: '' })
  assert.equal(denied.kind, 'error')
  assert.equal(cleared, 0)

  const bunny = fakeAgent('bunny-c', 'bunny')
  const usage = await definition.handler({ agent: bunny, rawInput: ' extra' })
  assert.equal(usage.kind, 'error')
  assert.equal(cleared, 0)

  const ok = await definition.handler({ agent: bunny, rawInput: '' })
  assert.equal(ok.kind, 'success')
  assert.equal(cleared, 1)
  const payload = clearResultPayload(ok.result ?? ok)
  assert.deepEqual(payload, { archivedSessionId: 'bunny-c', sessionId: 'new-session', workspaceId: 'ws-1' })
})

function fakeClearAdapter({ workspace, oldId, newId }) {
  const state = {
    workspaces: [workspace],
    sessions: new Map([[oldId, { id: oldId, events: [{ type: 'turn/start' }] }]]),
    archived: [],
    pinned: [],
    archiveCalls: [],
    createCalls: [],
    renames: [],
    pinnedCalls: [],
    seededIds: [],
    deleted: [],
  }
  return {
    state,
    async listWorkspaces() { return state.workspaces.map((ws) => ({ ...ws, sessionIds: [...ws.sessionIds] })) },
    async getWorkspace(id) {
      const found = state.workspaces.find((ws) => ws.workspaceId === id)
      return found === undefined ? null : { ...found, sessionIds: [...found.sessionIds] }
    },
    async pinnedSessionIds() { return [...state.pinned] },
    async archivedSessionIds() { return [...state.archived] },
    async assertPreset(preset) { assert.equal(preset, PROJECT_BUNNY_PRESET) },
    async archiveSession(sessionId, options) {
      state.archiveCalls.push({ sessionId, options })
      if (!state.archived.includes(sessionId)) state.archived.push(sessionId)
      state.pinned = state.pinned.filter((id) => id !== sessionId)
    },
    async findWorkspaceForSession(sessionId, cwd) {
      const bySession = state.workspaces.find((ws) => ws.sessionIds.includes(sessionId))
      if (bySession !== undefined) return { ...bySession, sessionIds: [...bySession.sessionIds] }
      if (typeof cwd === 'string' && cwd !== '') {
        const found = state.workspaces.find((ws) => ws.path === cwd)
        if (found !== undefined) return { ...found, sessionIds: [...found.sessionIds] }
      }
      return null
    },
    async createSession(request) {
      state.createCalls.push(request)
      assert.equal(request.agentPreset, PROJECT_BUNNY_PRESET)
      if (request.workspaceId !== undefined) {
        const ws = state.workspaces.find((candidate) => candidate.workspaceId === request.workspaceId)
        assert.ok(ws)
        ws.sessionIds.push(newId)
      }
      state.sessions.set(newId, { id: newId, events: [] })
      return { sessionId: newId, agentPreset: PROJECT_BUNNY_PRESET }
    },
    async renameSession(sessionId, title) {
      state.renames.push({ sessionId, title })
      return title
    },
    async seedVisible(sessionId) {
      state.seededIds.push(sessionId)
      return { seeded: true, live: true }
    },
    async pinSession(sessionId) {
      state.pinnedCalls.push(sessionId)
      if (!state.pinned.includes(sessionId)) state.pinned = [sessionId, ...state.pinned]
    },
    async unpinSession(sessionId) {
      state.pinned = state.pinned.filter((id) => id !== sessionId)
    },
    deleteSession(sessionId) { state.deleted.push(sessionId) },
  }
}

function seedProjectRecord(store, workspace, sessionId) {
  store.data.projects[workspace.workspaceId] = {
    version: 1,
    workspaceId: workspace.workspaceId,
    workspacePath: workspace.path,
    workspaceTitle: workspace.title,
    enabled: true,
    sessionId,
    preset: PROJECT_BUNNY_PRESET,
    sessionTitle: '内置 Bunny：' + workspace.title,
    managedPin: true,
    pinnedByPlugin: true,
    userUnpinned: false,
    archived: false,
    settings: { rules: '' },
    provisionError: '',
    itemLinks: [],
    createdAt: 1000,
    updatedAt: 1000,
    revision: 1,
  }
  store.data.updatedAt = 1000
}

test('managed Project Bunny clear archives the old session, resets the project session, and preserves history', async () => {
  const workspace = { workspaceId: 'ws-1', title: 'Project One', path: '/tmp/project-one', sessionIds: ['old-1'] }
  const adapter = fakeClearAdapter({ workspace, oldId: 'old-1', newId: 'new-1' })
  const probes = []
  const store = new ProjectBunnyStore({ path: '', adapter, clock: () => 2000, probe: (row) => probes.push(row) })
  store.load()
  seedProjectRecord(store, workspace, 'old-1')
  adapter.state.pinned = ['old-1']

  const outcome = await store.clearSession('old-1', {})
  assert.equal(outcome.archivedSessionId, 'old-1')
  assert.equal(outcome.sessionId, 'new-1')
  assert.equal(outcome.workspaceId, 'ws-1')
  assert.equal(outcome.createdSession, true)
  assert.equal(outcome.pinned, true)
  assert.deepEqual(adapter.state.archiveCalls, [{ sessionId: 'old-1', options: { stopActivity: true } }])
  assert.deepEqual(adapter.state.archived, ['old-1'])
  assert.deepEqual(adapter.state.createCalls, [{ workspaceId: 'ws-1', agentPreset: PROJECT_BUNNY_PRESET }])
  assert.deepEqual(adapter.state.renames, [{ sessionId: 'new-1', title: '内置 Bunny：Project One' }])
  assert.deepEqual(adapter.state.seededIds, ['new-1'])
  assert.deepEqual(adapter.state.pinnedCalls, ['new-1'])
  assert.deepEqual(adapter.state.pinned, ['new-1'])
  // Archive retains history; nothing is physically deleted.
  assert.equal(adapter.state.sessions.has('old-1'), true)
  assert.deepEqual(adapter.state.sessions.get('old-1').events, [{ type: 'turn/start' }])
  assert.deepEqual(adapter.state.deleted, [])
  // Project record now points to the new clean session; old id is gone from live records.
  const snapshot = store.snapshot()
  assert.equal(snapshot.byId['ws-1'].sessionId, 'new-1')
  assert.equal(snapshot.bySessionId['old-1'], undefined)
  assert.equal(snapshot.bySessionId['new-1'].workspaceId, 'ws-1')
  assert.equal(snapshot.projects.length, 1)
  assert.ok(probes.some((row) => row.event === 'project-clear' && row.archivedSessionId === 'old-1' && row.sessionId === 'new-1'))
})

test('plain bunny preset session clear archives old session and creates a fresh bunny session in the same workspace', async () => {
  const workspace = { workspaceId: 'ws-2', title: 'Project Two', path: '/tmp/project-two', sessionIds: ['old-2'] }
  const adapter = fakeClearAdapter({ workspace, oldId: 'old-2', newId: 'new-2' })
  const probes = []
  const store = new ProjectBunnyStore({ path: '', adapter, clock: () => 3000, probe: (row) => probes.push(row) })
  store.load()

  const outcome = await store.clearSession('old-2', { cwd: '/tmp/project-two' })
  assert.equal(outcome.archivedSessionId, 'old-2')
  assert.equal(outcome.sessionId, 'new-2')
  assert.equal(outcome.workspaceId, 'ws-2')
  assert.equal(outcome.project, undefined)
  assert.deepEqual(adapter.state.archiveCalls, [{ sessionId: 'old-2', options: { stopActivity: true } }])
  assert.deepEqual(adapter.state.createCalls, [{ workspaceId: 'ws-2', agentPreset: PROJECT_BUNNY_PRESET }])
  assert.deepEqual(adapter.state.seededIds, ['new-2'])
  assert.equal(adapter.state.sessions.has('old-2'), true)
  assert.equal(store.snapshot().projects.length, 0)
  assert.ok(probes.some((row) => row.event === 'clear-session' && row.archivedSessionId === 'old-2' && row.sessionId === 'new-2'))
})
