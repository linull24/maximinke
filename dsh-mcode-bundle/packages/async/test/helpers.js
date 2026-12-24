/** Shared in-memory fakes for dsh-plugin-async unit tests. */

export function createFakeCtx(initialServices = {}) {
  const services = { ...initialServices }
  const provided = new Map()
  const listeners = new Map()
  const effects = []
  const emit = (name, ...args) => {
    const set = listeners.get(name)
    if (set === undefined) return
    for (const listener of [...set]) {
      try {
        listener(...args)
      } catch (error) {
        if (name !== 'session/event' && name !== 'session/disposed') throw error
      }
    }
  }
  const ctx = {
    get(name) {
      if (provided.has(name)) return provided.get(name)
      return services[name]
    },
    setService(name, value) {
      services[name] = value
    },
    provide(name, value) {
      provided.set(name, value)
      return () => {
        if (provided.get(name) === value) provided.delete(name)
      }
    },
    on(name, listener) {
      let set = listeners.get(name)
      if (set === undefined) {
        set = new Set()
        listeners.set(name, set)
      }
      set.add(listener)
      return () => {
        if (set.has(listener)) {
          set.delete(listener)
          return true
        }
        return false
      }
    },
    emit,
    effect(create, label = '') {
      const iterator = create()
      const disposers = []
      let step = iterator.next()
      while (!step.done) {
        if (typeof step.value !== 'function') throw new TypeError('fake ctx.effect requires disposer functions')
        disposers.push(step.value)
        step = iterator.next()
      }
      let disposed = false
      const dispose = async () => {
        if (disposed) return
        disposed = true
        for (let index = disposers.length - 1; index >= 0; index -= 1) {
          await disposers[index]()
        }
      }
      effects.push({ label, disposers, dispose })
      return dispose
    },
    effects,
    consumedListeners() {
      let total = 0
      for (const set of listeners.values()) total += set.size
      return total
    },
  }
  return ctx
}

export class FakeAgents {
  constructor(agents = []) {
    this.map = new Map()
    for (const agent of agents) this.add(agent)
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

export class FakeJobs {
  constructor() {
    this.records = new Map()
    this.subscriptions = new Set()
    this.nextId = 1
    this.controllers = 0
    this.removedJobs = []
    this.emittedOutputs = []
    this.events = {
      subscribe: (filter, listener) => {
        const entry = { filter, listener }
        this.subscriptions.add(entry)
        return () => this.subscriptions.delete(entry)
      },
    }
  }
  attachController(name) {
    this.controllers += 1
    return () => {
      this.controllers -= 1
    }
  }
  view(rec) {
    return {
      id: rec.id,
      kind: rec.kind,
      label: rec.label,
      ...(rec.owner === undefined ? {} : { owner: rec.owner }),
      status: rec.status,
      startedAt: rec.startedAt,
      ...(rec.finishedAt === undefined ? {} : { finishedAt: rec.finishedAt }),
      output: { total: 0, earliest: 0 },
    }
  }
  emit(event) {
    for (const entry of [...this.subscriptions]) {
      const filter = entry.filter
      if (filter?.owner !== undefined && event.job.owner !== undefined && event.job.owner !== filter.owner) continue
      try {
        entry.listener(event)
      } catch {
        // The fake mirrors contained delivery.
      }
    }
  }
  start(spec) {
    if (this.controllers <= 0) throw new Error('background jobs unavailable: no job controller serves this agent')
    const id = spec.kind + '-' + String(this.nextId++).padStart(16, '0')
    const rec = {
      id,
      kind: spec.kind,
      label: spec.label,
      owner: spec.owner,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: undefined,
      waiters: new Set(),
      awaited: false,
      hooks: undefined,
      killReason: undefined,
    }
    const handle = {
      id,
      append: (text, options) => { this.emittedOutputs.push({ id, text, options }) },
      updateProgress: () => {},
    }
    const hooks = spec.run(handle)
    rec.hooks = hooks
    this.records.set(id, rec)
    this.emit({ type: 'registered', job: this.view(rec) })
    Promise.resolve(hooks.done).then((outcome) => {
      if (rec.status !== 'running' && rec.status !== 'stopping') return
      rec.status = outcome?.status ?? 'completed'
      rec.finishedAt = Date.now()
      rec.awaited = rec.waiters.size > 0
      const activeWaiters = [...rec.waiters]
      rec.waiters.clear()
      for (const waiter of activeWaiters) waiter.resolve(this.view(rec))
      this.emit({ type: 'settled', job: this.view(rec), cause: rec.killReason !== undefined ? 'kill' : 'producer', awaited: rec.awaited })
    }, () => {})
    return id
  }
  expect(id, caller) {
    const rec = this.records.get(String(id))
    if (rec === undefined) throw new Error('job not found: ' + String(id))
    if (rec.owner !== undefined && caller !== undefined && caller !== rec.owner) throw new Error('job belongs to another session: ' + String(id))
    if (rec.owner !== undefined && caller === undefined) throw new Error('job belongs to another session: ' + String(id))
    return rec
  }
  list(caller) {
    const rows = []
    for (const rec of this.records.values()) {
      if (rec.owner === undefined || rec.owner === caller) rows.push(this.view(rec))
    }
    return rows
  }
  get(id, caller) {
    return this.view(this.expect(id, caller))
  }
  kill(id, caller, reason) {
    const rec = this.expect(id, caller)
    if (rec.status !== 'running') return 'already-finished'
    rec.status = 'stopping'
    rec.killReason = reason
    rec.hooks?.cancel?.(reason)
    return 'requested'
  }
  wait(id, timeoutMs, caller, signal) {
    const rec = this.expect(id, caller)
    if (rec.status !== 'running' && rec.status !== 'stopping') return Promise.resolve(this.view(rec))
    if (signal?.aborted) {
      const error = new Error('wait aborted')
      error.name = 'AbortError'
      return Promise.reject(error)
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, onAbort: undefined, timer: undefined }
      const cleanup = () => {
        rec.waiters.delete(waiter)
        clearTimeout(waiter.timer)
        if (signal !== undefined) signal.removeEventListener('abort', waiter.onAbort)
      }
      waiter.onAbort = () => {
        cleanup()
        const error = new Error('wait aborted')
        error.name = 'AbortError'
        reject(error)
      }
      if (signal !== undefined) signal.addEventListener('abort', waiter.onAbort, { once: true })
      waiter.timer = setTimeout(() => {
        cleanup()
        resolve(this.view(rec))
      }, timeoutMs)
      rec.waiters.add(waiter)
    })
  }
  remove(id, caller) {
    const rec = this.expect(id, caller)
    if (rec.status === 'running' || rec.status === 'stopping') {
      throw new Error('job ' + String(id) + ' is still ' + rec.status + '; kill it and wait for settlement before removing it')
    }
    this.records.delete(String(id))
    this.removedJobs.push(String(id))
    this.emit({ type: 'removed', job: this.view(rec) })
  }
}

export function createFakeSession(id, events = []) {
  const list = [...events]
  return {
    id,
    events: list,
    // dsh 0.4 non-deprecated async read; tests exercise the preferred path.
    readEvents() {
      if (this.noReadEvents === true) throw new Error('readEvents unavailable')
      return Promise.resolve([...list])
    },
    snapshotEvents() {
      return [...list]
    },
    push(event) {
      list.push({ ...event, seq: list.length })
    },
  }
}

export function createFakeAgent(options = {}) {
  const id = options.id ?? 'agent-a'
  const session = options.session ?? createFakeSession(id, options.events ?? [])
  const agent = {
    id,
    status: options.status ?? 'running',
    session,
    inbox: {
      nextStep: [],
      nextTurn: [],
      ...(options.inbox ?? {}),
    },
    deliveries: [],
    followup(message) {
      this.deliveries.push({ kind: 'followup', message })
      this.status = 'running'
    },
    steer(message) {
      this.deliveries.push({ kind: 'steer', message })
      this.inbox.nextStep.push(message)
    },
    inject(message) {
      this.deliveries.push({ kind: 'inject', message })
      this.inbox.nextStep.push(message)
    },
  }
  return agent
}

export function createFakeJobView(overrides = {}) {
  return {
    id: overrides.id ?? 'job-1',
    kind: overrides.kind ?? 'bash',
    label: overrides.label ?? 'job',
    status: overrides.status ?? 'running',
    startedAt: Date.now(),
    output: { total: 0, earliest: 0 },
    ...overrides,
  }
}
