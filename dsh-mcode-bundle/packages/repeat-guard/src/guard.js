/**
 * Pure in-memory repeat-call guard for dsh's tools/pre-execute waterfall.
 *
 * No timers, no polling: the guard only updates counters when a tool call
 * enters the pipeline and releases state from agent/session lifecycle events.
 */

export const DEFAULT_MAX_REPEATS = 2
export const DEFAULT_SCOPE = 'session'
export const REPEAT_CALL_ERROR_NAME = 'RepeatCallGuardError'
export const REPEAT_CALL_ERROR_CODE = 'DUPLICATE_TOOL_CALL_REJECTED'

/**
 * Normalize plugin config.
 * maxRepeats is the number of consecutive identical calls allowed; the next
 * call (maxRepeats + 1) is denied. Default 2 means two identical calls pass
 * and the third is rejected.
 */
export function normalizeConfig(config = {}) {
  const rawMax = config?.maxRepeats
  const maxRepeats = Number.isSafeInteger(rawMax) && rawMax >= 1 ? rawMax : DEFAULT_MAX_REPEATS
  const scope = config?.scope === 'agent' || config?.scope === 'session' ? config.scope : DEFAULT_SCOPE
  return {
    enabled: config?.enabled !== false,
    maxRepeats,
    scope,
    probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '',
  }
}

/** Deterministic JSON-like serialization with recursively sorted object keys. */
export function stableStringify(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null'
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map((item) => stableStringify(item)).join(',') + ']'
  if (typeof value === 'object') {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined && typeof value[key] !== 'function' && typeof value[key] !== 'symbol')
      .sort()
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
  }
  return JSON.stringify(String(value))
}

function parseToolArguments(raw) {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function withoutFields(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const copy = {}
  for (const [key, item] of Object.entries(value)) {
    if (fields.includes(key)) continue
    copy[key] = item
  }
  return copy
}

/**
 * Canonical arguments used for equality.
 * - run_code compares the code string so a changed description cannot bypass
 *   the guard.
 * - bash compares the command string so a changed description, justification,
 *   timeout or workdir cannot bypass the guard.
 * - every other tool compares full arguments through stable serialization.
 */
export function canonicalToolArguments(toolName, rawArguments) {
  const args = parseToolArguments(rawArguments)
  if (toolName === 'run_code') {
    if (args !== null && typeof args === 'object' && !Array.isArray(args) && typeof args.code === 'string') {
      return { code: args.code }
    }
    if (typeof args === 'string') return { code: args }
    return withoutFields(args, ['description'])
  }
  if (toolName === 'bash') {
    if (args !== null && typeof args === 'object' && !Array.isArray(args) && typeof args.command === 'string') {
      return { command: args.command }
    }
    if (typeof args === 'string') return { command: args }
    return withoutFields(args, ['description', 'justification'])
  }
  return args
}

export function toolCallSignature(exec) {
  const toolName = typeof exec?.name === 'string' ? exec.name : ''
  const canonical = canonicalToolArguments(toolName, exec?.arguments)
  return toolName + '\u0000' + stableStringify(canonical)
}

function nonEmptyId(value) {
  return value === undefined || value === null ? '' : String(value)
}

/** Resolve the per-agent/per-session state key and cleanup identities. */
export function scopeIdentityOf(exec, scope = DEFAULT_SCOPE) {
  const agent = exec?.agent
  const agentId = nonEmptyId(agent?.id)
  const sessionId = nonEmptyId(agent?.session?.id)
  if (scope === 'agent') {
    const key = agentId !== '' ? 'agent:' + agentId : sessionId !== '' ? 'session:' + sessionId : ''
    return { key, agentId, sessionId }
  }
  const key = sessionId !== '' ? 'session:' + sessionId : agentId !== '' ? 'agent:' + agentId : ''
  return { key, agentId, sessionId }
}

/**
 * Model-direct calls run with a model-step ToolStep; PTC nested calls carry a
 * parent or omit the step. Root and nested calls use separate consecutive
 * chains so nested program calls neither feed nor reset the top-level model
 * call chain.
 */
export function isNestedToolExecution(exec) {
  return exec?.parent !== undefined || exec?.toolStep === undefined
}

export function buildRejectionReason({ toolName, count, maxRepeats, nested }) {
  const where = nested ? '（run_code 内联调用）' : ''
  return '检测到重复轮询，系统已拒绝本次工具调用：' + toolName + where
    + ' 使用完全相同的工具名和参数已连续出现 ' + String(count)
    + ' 次（最多允许连续重复 ' + String(maxRepeats) + ' 次，第 ' + String(maxRepeats + 1) + ' 次起直接拒绝）。'
    + '该调用未执行。请勿原样重试同一调用；请改用事件等待、不同命令或不同参数，或推进实际工作。'
}

export function createRepeatCallGuard(options = {}) {
  const maxRepeats = Number.isSafeInteger(options.maxRepeats) && options.maxRepeats >= 1
    ? options.maxRepeats
    : DEFAULT_MAX_REPEATS
  const scope = options.scope === 'agent' || options.scope === 'session' ? options.scope : DEFAULT_SCOPE
  const states = new Map()

  function observe(exec) {
    if (exec === null || typeof exec !== 'object') return { allowed: true }
    const toolName = typeof exec.name === 'string' ? exec.name : ''
    if (toolName === '') return { allowed: true }
    const identity = scopeIdentityOf(exec, scope)
    if (identity.key === '') return { allowed: true }
    const nested = isNestedToolExecution(exec)
    const chainKey = nested ? 'nested' : 'root'
    const signature = toolCallSignature(exec)
    let record = states.get(identity.key)
    if (record === undefined) {
      record = { agentId: identity.agentId, sessionId: identity.sessionId, chains: {} }
      states.set(identity.key, record)
    }
    const previous = record.chains[chainKey]
    const count = previous !== undefined && previous.signature === signature ? previous.count + 1 : 1
    record.chains[chainKey] = { signature, toolName, count }
    if (count > maxRepeats) {
      return {
        allowed: false,
        toolName,
        count,
        maxRepeats,
        nested,
        signature,
        reason: buildRejectionReason({ toolName, count, maxRepeats, nested }),
      }
    }
    return { allowed: true, toolName, count, nested, signature }
  }

  function removeMatching(predicate) {
    let removed = 0
    for (const [key, record] of [...states]) {
      if (!predicate(record)) continue
      states.delete(key)
      removed += 1
    }
    return removed
  }

  function releaseAgent(agent) {
    const agentId = nonEmptyId(agent?.id)
    const sessionId = nonEmptyId(agent?.session?.id)
    if (agentId === '' && sessionId === '') return 0
    return removeMatching((record) => (agentId !== '' && record.agentId === agentId)
      || (sessionId !== '' && record.sessionId === sessionId))
  }

  function releaseSession(session) {
    const sessionId = nonEmptyId(session?.id)
    if (sessionId === '') return 0
    return removeMatching((record) => record.sessionId === sessionId)
  }

  function clear() {
    const size = states.size
    states.clear()
    return size
  }

  return {
    observe,
    releaseAgent,
    releaseSession,
    clear,
    size: () => states.size,
    stateOf: (exec) => states.get(scopeIdentityOf(exec, scope).key),
  }
}
