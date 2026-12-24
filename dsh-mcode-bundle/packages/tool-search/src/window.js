/**
 * Session-level Tool Search prefix window aligned with upstream's window.ts.
 *
 * From the start of a session (or a committed compaction / branch boundary) a
 * window freezes which candidate tools are declared inline and which stay in
 * the deferred catalog. Later model steps of the same window keep the same
 * declarations and catalog; a changed model/options fingerprint, a changed
 * inline definition, a loading change, or a compaction resets the window.
 * Activated deferred tools are projected as runtime-only marked definitions so
 * they become callable without being added to the fixed run_code declaration.
 */

import {
  isDeferredCandidate,
  markActivatedDeferred,
} from './view-policy.js'

function validDefinitions(definitions) {
  if (!Array.isArray(definitions)) return []
  return definitions.filter((definition) => definition !== null && typeof definition === 'object'
    && typeof definition.name === 'string')
}

/** What a declaration depends on; any difference is a changed definition. */
export function toolDefinitionSignature(definition) {
  return JSON.stringify([
    definition?.description ?? '',
    definition?.parameters ?? {},
    definition?.loading ?? null,
  ])
}

/** Options/model fingerprint of one Tool Search window. */
export function toolSearchWindowFingerprint(options, modelKey, ptc = true) {
  return JSON.stringify({ options, model: modelKey ?? null, ptc })
}

function freezeDefinition(definition) {
  return { ...definition }
}

/**
 * Start a window from the frozen deferred candidates of the first Turn.
 * @param {{ fingerprint: string, definitions: readonly object[], nowMs?: number }} input
 */
export function createSessionToolWindow(input) {
  const definitions = validDefinitions(input.definitions)
  const inlineOrder = []
  const inline = new Map()
  const deferred = new Map()
  const deferredOrder = []
  for (const definition of definitions) {
    if (isDeferredCandidate(definition)) continue
    inlineOrder.push(definition.name)
  }
  for (const definition of definitions) {
    if (!isDeferredCandidate(definition)) continue
    deferred.set(definition.name, {
      definition: freezeDefinition(definition),
      signature: toolDefinitionSignature(definition),
    })
    deferredOrder.push(definition.name)
  }
  return {
    fingerprint: input.fingerprint,
    startedAtMs: Number.isFinite(input.nowMs) ? input.nowMs : Date.now(),
    autoDecision: 'deferred',
    inlineOrder,
    inline,
    deferred,
    deferredOrder,
    gateways: true,
  }
}

/**
 * Check whether a later Turn/call may continue the frozen window.
 * @param {object} window
 * @param {{ fingerprint: string, definitions: readonly object[] }} input
 * @returns {{ window: object, event: 'continued' } | { reset: { reason: string, tools?: string[] } }}
 */
export function continueSessionToolWindow(window, input) {
  if (window === undefined) return { reset: { reason: 'no-window' } }
  if (window.fingerprint !== input.fingerprint) {
    return { reset: { reason: 'options or model changed' } }
  }
  const byName = new Map(validDefinitions(input.definitions).map((definition) => [definition.name, definition]))
  for (const [name, entry] of window.inline) {
    const current = byName.get(name)
    if (current === undefined || !isDeferredCandidate(current)) {
      return { reset: { reason: 'loading changed', tools: [name] } }
    }
    if (toolDefinitionSignature(current) !== entry.signature) {
      return { reset: { reason: 'inline definition changed', tools: [name] } }
    }
  }
  return { window, event: 'continued' }
}

/**
 * Project the window's model-facing seam view: frozen inline declarations plus
 * non-candidate tools and runtime-only activated deferred definitions.
 * @param {{ window: object, definitions: readonly object[], activeNames?: Iterable<string>, gatewayName?: string }} input
 */
export function projectSessionWindowView(input) {
  const { window } = input
  const definitions = validDefinitions(input.definitions)
  const active = input.activeNames instanceof Set ? input.activeNames : new Set(input.activeNames ?? [])
  const gatewayName = input.gatewayName ?? 'search_tools'
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  const selected = []
  const seen = new Set()

  const gateway = byName.get(gatewayName)
  if (gateway !== undefined) {
    selected.push(gateway)
    seen.add(gatewayName)
  }
  // Non-candidate tools follow the window's initial inline order, then any
  // current non-candidate additions.
  for (const name of window.inlineOrder) {
    if (seen.has(name)) continue
    const current = byName.get(name)
    if (current === undefined || isDeferredCandidate(current)) continue
    selected.push(current)
    seen.add(name)
  }
  for (const definition of definitions) {
    if (seen.has(definition.name) || isDeferredCandidate(definition)) continue
    selected.push(definition)
    seen.add(definition.name)
  }
  // Candidate declarations frozen inline (if any).
  for (const [name, entry] of window.inline) {
    if (seen.has(name)) continue
    selected.push(entry.definition)
    seen.add(name)
  }
  // Activated deferred tools are runtime-only: mark a clone so PTC can allow
  // them inside run_code without adding them to its fixed declaration.
  for (const name of window.deferredOrder) {
    if (!active.has(name) || seen.has(name)) continue
    const current = byName.get(name)
    const frozen = window.deferred.get(name)?.definition
    const definition = current !== undefined && isDeferredCandidate(current) ? current : frozen
    if (definition === undefined) continue
    selected.push(markActivatedDeferred(definition))
    seen.add(definition.name)
  }
  // A candidate that appeared after the window froze can still be searched
  // and activated without entering the fixed declaration.
  for (const definition of definitions) {
    if (!isDeferredCandidate(definition) || !active.has(definition.name) || seen.has(definition.name)) continue
    selected.push(markActivatedDeferred(definition))
    seen.add(definition.name)
  }
  return selected
}

/** Frozen catalog entries for system-prompt injection. */
export function windowCatalogDefinitions(window) {
  if (window === undefined) return []
  return window.deferredOrder
    .map((name) => window.deferred.get(name)?.definition)
    .filter((definition) => definition !== undefined)
}
