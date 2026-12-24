/**
 * toolView Service Definition: a serialized tool-view transformation
 * seam between ctx.tools and ptc-quickjs.
 *
 * Three roles:
 * - Service Definition: this ToolView registry (what transforms exist and
 *   how they compose);
 * - Provider: plugins registering transforms (Step 4 tool-search registers the
 *   deferred-tool filter provider);
 * - Consumer: ptc-quickjs resolves the transformed definition list before
 *   compiling its compact TypeScript signatures.
 *
 * Providers run serially in ascending priority then registration order. Every
 * transformation is synchronous because dsh's ToolRegistry listing is
 * synchronous; implementations must be pure for the given input view.
 */

export const TOOL_VIEW_SERVICE = 'toolView'
export const TOOL_VIEW_PROVIDER_PRIORITY = {
  toolSearch: 100,
}
const RESERVED_RUN_CODE = 'run_code'

function validateProviderDefinition(provider) {
  if (provider === null || typeof provider !== 'object') throw new TypeError('toolView provider must be an object')
  if (typeof provider.id !== 'string' || provider.id.length === 0) throw new TypeError('toolView provider requires a non-empty id')
  if (typeof provider.transform !== 'function') throw new TypeError('toolView provider requires a transform function')
  if (provider.priority !== undefined && !Number.isFinite(provider.priority)) throw new TypeError('toolView provider priority must be a finite number')
  return {
    id: provider.id,
    priority: provider.priority ?? 0,
    order: 0,
    transform: provider.transform,
  }
}

function validateViewOutput(providerId, definitions) {
  if (!Array.isArray(definitions)) {
    throw new TypeError('toolView provider "' + providerId + '" must return an array of tool definitions')
  }
  const seen = new Set()
  for (const definition of definitions) {
    if (definition === null || typeof definition !== 'object' || typeof definition.name !== 'string') {
      throw new TypeError('toolView provider "' + providerId + '" returned an invalid tool definition')
    }
    if (definition.name === RESERVED_RUN_CODE) {
      throw new Error('toolView provider "' + providerId + '" returned reserved tool name "run_code"')
    }
    if (seen.has(definition.name)) {
      throw new Error('toolView provider "' + providerId + '" returned duplicate tool "' + definition.name + '"')
    }
    seen.add(definition.name)
  }
  return definitions
}

export class ToolView {
  constructor() {
    /** @type {{ id: string, priority: number, order: number, transform: Function }[]} */
    this.providers = []
    /** @type {Set<Function>} */
    this.listeners = new Set()
    this.nextOrder = 0
    this.generation = 0
    this.disposed = false
  }

  /** Number of active transformation providers. */
  get providerCount() {
    return this.providers.length
  }

  /** Provider ids in execution order. */
  providerIds() {
    return this.orderedProviders().map((provider) => provider.id)
  }

  orderedProviders() {
    return [...this.providers].sort((left, right) => left.priority - right.priority || left.order - right.order)
  }

  /**
   * Register a transformation provider. Returns an idempotent disposer that
   * removes exactly this registration.
   * @param {{ id: string, priority?: number, transform: Function }} provider
   */
  registerProvider(provider) {
    if (this.disposed) throw new Error('toolView service is disposed')
    const record = validateProviderDefinition(provider)
    if (this.providers.some((existing) => existing.id === record.id)) {
      throw new Error('toolView provider "' + record.id + '" is already registered')
    }
    record.order = this.nextOrder
    this.nextOrder += 1
    this.providers.push(record)
    this.changed('provider-registered', record.id)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const index = this.providers.indexOf(record)
      if (index >= 0) this.providers.splice(index, 1)
      if (!this.disposed) this.changed('provider-removed', record.id)
    }
  }

  /**
   * Run every provider serially over the input definitions.
   * @param {readonly object[]} definitions
   * @param {object} [context]
   * @returns {{ definitions: readonly object[], providerIds: string[], generation: number }}
   */
  resolve(definitions, context = {}) {
    let current = [...(definitions ?? [])]
    const applied = []
    for (const provider of this.orderedProviders()) {
      const next = provider.transform(current, { ...context, providerIds: [...applied] })
      current = [...validateViewOutput(provider.id, next)]
      applied.push(provider.id)
    }
    return {
      definitions: current,
      providerIds: applied,
      generation: this.generation,
    }
  }

  /** Subscribe to provider registration/removal changes. */
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('toolView listener must be a function')
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  changed(type, id) {
    this.generation += 1
    const event = { type, id, generation: this.generation }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // A failing observer must not break registration or disposal.
      }
    }
  }

  /** Clear providers and listeners when the owning plugin unloads. */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.providers = []
    this.listeners.clear()
    this.generation += 1
  }
}
