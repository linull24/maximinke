/**
 * QuickJS Wasm sandbox wrapper for programmatic tool calling.
 *
 * Independent of Cordis and dsh: callers provide host callbacks for tool
 * dispatch (`callTool`) and persistent key/value storage (`loadValue` /
 * `storeValue`). The sandbox enforces a guest heap limit
 * (`setMemoryLimit`), a guest compute budget via the QuickJS interrupt
 * handler, a tool-call budget, and key/value limits. Host async calls use
 * QuickJS deferred promises driven by `executePendingJobs()`.
 *
 * Adapted from the upstream QuickJS PTC runtime (MIT); see NOTICE.md.
 * @module dsh-plugin-ptc-quickjs/src/sandbox
 */

import { getQuickJS } from 'quickjs-emscripten'

export const DEFAULT_LIMITS = Object.freeze({
  maxHeapBytes: 32 * 1024 * 1024,
  maxComputeMs: 5000,
  maxToolCalls: 100,
  maxStoreKeyLength: 128,
  maxStoreBytes: 64 * 1024,
  maxOutputBytes: 64 * 1024,
})

let sharedQuickJsPromise

/** Load the shared QuickJS Wasm module once per process. */
export function loadQuickJs() {
  if (sharedQuickJsPromise === undefined) sharedQuickJsPromise = getQuickJS()
  return sharedQuickJsPromise
}

function natural(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function normalizeLimits(input = {}) {
  return {
    maxHeapBytes: natural(input.maxHeapBytes, DEFAULT_LIMITS.maxHeapBytes) || DEFAULT_LIMITS.maxHeapBytes,
    maxComputeMs: natural(input.maxComputeMs, DEFAULT_LIMITS.maxComputeMs),
    maxToolCalls: natural(input.maxToolCalls, DEFAULT_LIMITS.maxToolCalls),
    maxStoreKeyLength: natural(input.maxStoreKeyLength, DEFAULT_LIMITS.maxStoreKeyLength) || DEFAULT_LIMITS.maxStoreKeyLength,
    maxStoreBytes: natural(input.maxStoreBytes, DEFAULT_LIMITS.maxStoreBytes),
    maxOutputBytes: natural(input.maxOutputBytes, DEFAULT_LIMITS.maxOutputBytes),
  }
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function guestErrorText(dumped) {
  if (typeof dumped === 'string') return dumped
  if (dumped !== null && typeof dumped === 'object') {
    if (typeof dumped.message === 'string') {
      return typeof dumped.name === 'string' && dumped.name !== ''
        ? `${dumped.name}: ${dumped.message}`
        : dumped.message
    }
  }
  try {
    return JSON.stringify(dumped)
  } catch {
    return String(dumped)
  }
}

function shortDisposeMessage(error) {
  const text = errorText(error)
  return text.slice(0, 200)
}

/**
 * Run one async JavaScript program in a fresh QuickJS runtime.
 *
 * The program is the body of an async function: top-level `await`, `return`,
 * `console.log`, `inspect`, `tools.<name>(args)`, `store(key, value, desc?)`,
 * and `load(key)` are available. The guest receives only the JSON canonical
 * values returned by the host tool bridge.
 *
 * @param {object} input
 * @param {string} input.code - async function body.
 * @param {readonly string[]} input.toolNames - tool bindings exposed on `tools`.
 * @param {Readonly<Record<string, string>>} [input.unavailableTools] - known tool names not
 *   exposed in this view, mapped to a reason suffix used in a helpful access error.
 * @param {(request: { requestId: string, name: string, argsJson: string }) => Promise<string>} input.callTool
 * @param {(key: string) => string | undefined} [input.loadValue]
 * @param {(key: string, valueJson: string, desc?: string) => void} [input.storeValue]
 * @param {AbortSignal} [input.signal]
 * @param {number} [input.maxHeapBytes]
 * @param {number} [input.maxComputeMs]
 * @param {number} [input.maxToolCalls]
 * @param {number} [input.maxStoreKeyLength]
 * @param {number} [input.maxStoreBytes]
 * @param {number} [input.maxOutputBytes]
 * @param {(diagnostic: { code: string, message: string }) => void} [input.onRuntimeDisposeFailed]
 * @param {object} [options]
 * @param {object} [options.quickJs] - preloaded QuickJS module (tests).
 * @param {() => Promise<object>} [options.getQuickJs]
 * @returns {Promise<object>} result record.
 */
export async function runQuickJsProgram(input, options = {}) {
  const limits = normalizeLimits(input)
  const startedAt = Date.now()
  const code = typeof input.code === 'string' ? input.code : ''
  const allowedNames = new Set((input.toolNames ?? []).filter((name) => typeof name === 'string'))
  const unavailableTools = input.unavailableTools !== null && typeof input.unavailableTools === 'object'
    ? Object.fromEntries(Object.entries(input.unavailableTools).filter(([name, reason]) => typeof name === 'string' && typeof reason === 'string'))
    : {}
  const timers = new Map()
  const logs = []
  const writeKeys = []
  let logsTruncated = false
  let outputBytes = 0
  let toolCalls = 0
  let timedOut = false
  let aborted = Boolean(input.signal?.aborted)
  let stopped = false
  let elapsedMs = 0
  let startedComputeAt
  let computeDepth = 0
  const pending = new Map()
  let pumping = false
  let rootHandle
  let decodeHandle
  let encodeHandle
  let stopReject
  const stopPromise = new Promise((_resolve, reject) => { stopReject = reject })
  stopPromise.catch(() => {})

  const quickJs = options.quickJs ?? await (options.getQuickJs ?? loadQuickJs)()
  const runtime = quickJs.newRuntime()
  runtime.setMemoryLimit(limits.maxHeapBytes)
  const context = runtime.newContext()

  const currentComputeMs = () => elapsedMs + (startedComputeAt === undefined ? 0 : performance.now() - startedComputeAt)
  const measure = (operation) => {
    computeDepth += 1
    if (computeDepth > 1) {
      try {
        return operation()
      } finally {
        computeDepth -= 1
      }
    }
    startedComputeAt = performance.now()
    try {
      return operation()
    } finally {
      computeDepth -= 1
      elapsedMs += performance.now() - startedComputeAt
      startedComputeAt = undefined
    }
  }
  const checkInterrupted = () => {
    if (stopped || input.signal?.aborted) {
      aborted = aborted || Boolean(input.signal?.aborted)
      return true
    }
    if (currentComputeMs() >= limits.maxComputeMs) {
      timedOut = true
      return true
    }
    return false
  }
  runtime.setInterruptHandler(checkInterrupted)

  const stopWith = (reason) => {
    if (stopped) return
    stopped = true
    stopReject(new Error(reason))
    for (const deferred of pending.values()) {
      if (!deferred.alive) continue
      try {
        const error = context.newError(reason)
        deferred.reject(error)
        error.dispose()
      } catch {
        // The runtime may already be unusable after an interrupt.
      }
    }
    try {
      runtime.executePendingJobs()
    } catch {
      // Cancellation jobs are best effort; the outer run returns a stopped result.
    }
  }
  const onAbort = () => {
    aborted = true
    stopWith('QuickJS execution aborted')
  }
  if (input.signal !== undefined) {
    if (input.signal.aborted) onAbort()
    else input.signal.addEventListener('abort', onAbort, { once: true })
  }

  const pump = () => {
    if (pumping || stopped) return
    pumping = true
    try {
      measure(() => {
        const result = runtime.executePendingJobs()
        if ('error' in result && result.error) {
          result.error.dispose()
          if (timedOut || aborted || currentComputeMs() >= limits.maxComputeMs) {
            if (currentComputeMs() >= limits.maxComputeMs) timedOut = true
            stopWith(timedOut ? 'QuickJS compute budget exceeded' : 'QuickJS execution aborted')
          }
        }
      })
    } finally {
      pumping = false
    }
  }

  const decodeResult = (resultJson) => {
    if (decodeHandle === undefined) throw new Error('QuickJS result decoder is not ready')
    const text = context.newString(resultJson)
    try {
      const decoded = context.callFunction(decodeHandle, context.undefined, text)
      if ('value' in decoded) return { value: decoded.value }
      return { error: decoded.error }
    } finally {
      text.dispose()
    }
  }
  const settleDeferred = (requestId, deferred, resultJson) => {
    pending.delete(requestId)
    if (stopped || !deferred.alive) {
      if (deferred.alive) deferred.dispose()
      return
    }
    try {
      const decoded = decodeResult(resultJson)
      if ('value' in decoded) {
        measure(() => deferred.resolve(decoded.value))
        decoded.value.dispose()
      } else {
        deferred.reject(decoded.error)
        decoded.error.dispose()
      }
    } catch (error) {
      try {
        const failure = context.newError(errorText(error))
        deferred.reject(failure)
        failure.dispose()
      } catch {
        // Settling failure is reported through the outer stop path.
      }
    } finally {
      if (deferred.alive) deferred.dispose()
      queueMicrotask(pump)
    }
  }
  const rejectDeferred = (requestId, deferred, error) => {
    pending.delete(requestId)
    if (stopped || !deferred.alive) {
      if (deferred.alive) deferred.dispose()
      return
    }
    try {
      const failure = context.newError(errorText(error))
      deferred.reject(failure)
      failure.dispose()
    } finally {
      if (deferred.alive) deferred.dispose()
      queueMicrotask(pump)
    }
  }

  const callCallback = context.newFunction('__hostCall', (nameHandle, argsHandle) => {
    const deferred = context.newPromise()
    try {
      const name = context.typeof(nameHandle) === 'string' ? context.getString(nameHandle) : ''
      const argsJson = context.typeof(argsHandle) === 'string' ? context.getString(argsHandle) : '{}'
      if (!allowedNames.has(name)) throw new Error(`Tool is not available here: ${name}`)
      if (stopped || input.signal?.aborted) {
        aborted = aborted || Boolean(input.signal?.aborted)
        throw new Error('QuickJS execution stopped')
      }
      toolCalls += 1
      if (toolCalls > limits.maxToolCalls) {
        throw new Error(`tool call limit exceeded (${limits.maxToolCalls})`)
      }
      const requestId = `ptc-${toolCalls}`
      pending.set(requestId, deferred)
      Promise.resolve()
        .then(() => input.callTool({ requestId, name, argsJson }))
        .then(
          (resultJson) => {
            const text = typeof resultJson === 'string' ? resultJson : JSON.stringify(resultJson ?? null)
            settleDeferred(requestId, deferred, text)
          },
          (error) => { rejectDeferred(requestId, deferred, error) },
        )
    } catch (error) {
      try {
        const failure = context.newError(errorText(error))
        deferred.reject(failure)
        failure.dispose()
      } finally {
        if (deferred.alive) deferred.dispose()
      }
    }
    return deferred.handle
  })
  context.setProp(context.global, '__hostCall', callCallback)
  callCallback.dispose()

  const consoleCallback = context.newFunction('__hostConsole', (lineHandle) => {
    if (stopped) return
    const line = context.typeof(lineHandle) === 'string'
      ? context.getString(lineHandle)
      : '[run_code dropped a non-string console line]'
    if (logsTruncated) return
    const bytes = line.length + 1
    if (outputBytes + bytes > limits.maxOutputBytes) {
      const remaining = Math.max(0, limits.maxOutputBytes - outputBytes)
      logs.push(line.slice(0, remaining))
      logsTruncated = true
      outputBytes = limits.maxOutputBytes
      return
    }
    logs.push(line)
    outputBytes += bytes
  })
  context.setProp(context.global, '__hostConsole', consoleCallback)
  consoleCallback.dispose()

  const storeCallback = context.newFunction('__hostStore', (keyHandle, valueHandle, descHandle) => {
    const key = context.typeof(keyHandle) === 'string' ? context.getString(keyHandle) : ''
    const valueJson = context.typeof(valueHandle) === 'string' ? context.getString(valueHandle) : ''
    const desc = context.typeof(descHandle) === 'string' ? context.getString(descHandle) : undefined
    let refusal
    if (key.length === 0 || key.length > limits.maxStoreKeyLength) {
      refusal = `store key must be a non-empty string of at most ${limits.maxStoreKeyLength} characters`
    } else if (valueJson.length > limits.maxStoreBytes) {
      refusal = `store value exceeds the ${limits.maxStoreBytes}-character per-value limit`
    } else if (valueJson.length === 0) {
      refusal = 'store value must be lossless JSON text'
    }
    if (refusal !== undefined) return context.newString(refusal)
    if (typeof input.storeValue === 'function') {
      try {
        input.storeValue(key, valueJson, desc)
      } catch (error) {
        return context.newString(errorText(error))
      }
    }
    if (!writeKeys.includes(key)) writeKeys.push(key)
    return undefined
  })
  context.setProp(context.global, '__hostStore', storeCallback)
  storeCallback.dispose()

  const loadCallback = context.newFunction('__hostLoad', (keyHandle) => {
    const key = context.typeof(keyHandle) === 'string' ? context.getString(keyHandle) : ''
    if (typeof input.loadValue !== 'function') return undefined
    try {
      const value = input.loadValue(key)
      if (typeof value !== 'string') return undefined
      return context.newString(value)
    } catch {
      return undefined
    }
  })
  context.setProp(context.global, '__hostLoad', loadCallback)
  loadCallback.dispose()

  const delayCallback = context.newFunction('__hostDelay', (idHandle, msHandle) => {
    const deferred = context.newPromise()
    try {
      const id = context.typeof(idHandle) === 'string'
        ? context.getString(idHandle)
        : String(context.typeof(idHandle) === 'number' ? context.getNumber(idHandle) : '')
      const rawMs = context.typeof(msHandle) === 'number' ? context.getNumber(msHandle) : 0
      const ms = Math.max(0, Math.min(2147483647, Number.isFinite(rawMs) ? rawMs : 0))
      if (stopped || input.signal?.aborted) {
        aborted = aborted || Boolean(input.signal?.aborted)
        throw new Error('QuickJS execution stopped')
      }
      const timeout = setTimeout(() => {
        timers.delete(id)
        if (stopped || !deferred.alive) {
          if (deferred.alive) deferred.dispose()
          return
        }
        try {
          measure(() => deferred.resolve(context.undefined))
        } catch {
          // A disposal race can leave the deferred unusable; the outer stop path owns the result.
        } finally {
          if (deferred.alive) deferred.dispose()
          queueMicrotask(pump)
        }
      }, ms)
      timers.set(id, { timeout, deferred })
    } catch (error) {
      try {
        const failure = context.newError(errorText(error))
        deferred.reject(failure)
        failure.dispose()
      } finally {
        if (deferred.alive) deferred.dispose()
      }
    }
    return deferred.handle
  })
  context.setProp(context.global, '__hostDelay', delayCallback)
  delayCallback.dispose()

  const clearTimerCallback = context.newFunction('__hostClearTimer', (idHandle) => {
    const id = context.typeof(idHandle) === 'string'
      ? context.getString(idHandle)
      : String(context.typeof(idHandle) === 'number' ? context.getNumber(idHandle) : '')
    const timer = timers.get(id)
    if (timer === undefined) return
    timers.delete(id)
    clearTimeout(timer.timeout)
    if (timer.deferred.alive) timer.deferred.dispose()
  })
  context.setProp(context.global, '__hostClearTimer', clearTimerCallback)
  clearTimerCallback.dispose()

  const setupScript = `
(() => {
  const __decode = (text) => JSON.parse(text);
  const __stringify = JSON.stringify;
  const __parse = JSON.parse;
  const __consoleSink = globalThis.__hostConsole;
  const __callSink = globalThis.__hostCall;
  const __storeSink = globalThis.__hostStore;
  const __loadSink = globalThis.__hostLoad;
  const __delaySink = globalThis.__hostDelay;
  const __clearTimerSink = globalThis.__hostClearTimer;
  const __unavailableReasons = ${JSON.stringify(unavailableTools)};
  const __pendingTimers = new Map();
  let __timerSeq = 0;
  const __format = (value) => {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.name + ': ' + value.message;
    try {
      const json = __stringify(value);
      if (json !== undefined) return json;
    } catch {}
    try { return String(value); } catch { return '[unprintable]'; }
  };
  const __log = (...args) => __consoleSink(args.map(__format).join(' '));
  globalThis.console = { log: __log, info: __log, warn: __log, error: __log, debug: __log };
  globalThis.inspect = (...args) => { for (const item of args) __log(item); };
  const __encodeArgs = (args) => {
    if (args === undefined) return '{}';
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      throw new TypeError('tool arguments must be an object');
    }
    const text = __stringify(args);
    if (typeof text !== 'string') throw new TypeError('tool arguments are not JSON-serializable');
    return text;
  };
  const __tools = Object.create(null);
  const __addMessageToStack = (error) => {
    try {
      if (error && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') {
        const name = typeof error.name === 'string' && error.name !== '' ? error.name : 'Error';
        const prefix = name + ': ' + error.message;
        if (typeof error.stack === 'string' && !error.stack.includes(error.message)) {
          error.stack = prefix + '\\n' + error.stack;
        } else if (typeof error.stack !== 'string') {
          error.stack = prefix;
        }
      }
    } catch {}
    return error;
  };
  for (const __name of ${JSON.stringify([...allowedNames])}) {
    Object.defineProperty(__tools, __name, {
      enumerable: true,
      value: (args) => __callSink(__name, __encodeArgs(args)).then(undefined, (error) => {
        throw __addMessageToStack(error);
      }),
    });
  }
  globalThis.tools = new Proxy(__tools, {
    get(target, prop, receiver) {
      if (typeof prop === 'symbol') return target[prop];
      if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
      if (prop === 'then' || prop === 'toJSON' || prop === 'toString' || prop === 'valueOf') return undefined;
      const known = __unavailableReasons[prop];
      const reason = known || 'is not exposed in this run_code view. Only tools listed in the run_code description are callable; use top-level search_tools to activate deferred tools for the next model step.';
      throw new Error('Tool "' + prop + '" ' + reason);
    },
  });
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (typeof fn !== 'function') throw new TypeError('setTimeout requires a function callback');
    const raw = Number(ms);
    const delay = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    const id = ++__timerSeq;
    __pendingTimers.set(id, { fn, args });
    __delaySink(String(id), delay).then(() => {
      const pendingTimer = __pendingTimers.get(id);
      if (pendingTimer === undefined) return;
      __pendingTimers.delete(id);
      pendingTimer.fn(...pendingTimer.args);
    });
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const key = Number(id);
    if (!Number.isFinite(key)) return;
    __pendingTimers.delete(key);
    __clearTimerSink(String(key));
  };
  globalThis.store = (key, value, desc) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > ${limits.maxStoreKeyLength}) {
      throw new TypeError('store key must be a non-empty string of at most ${limits.maxStoreKeyLength} characters');
    }
    if (value === undefined) throw new TypeError('store cannot delete a key: store(key, undefined) is not supported');
    if (desc !== undefined && typeof desc !== 'string') throw new TypeError('store description must be a string');
    const json = __stringify(value);
    if (typeof json !== 'string') throw new TypeError('store value is not JSON-serializable');
    if (json.length > ${limits.maxStoreBytes}) {
      throw new TypeError('store value exceeds the ${limits.maxStoreBytes}-character per-value limit');
    }
    const refusal = __storeSink(key, json, desc);
    if (typeof refusal === 'string') throw new TypeError(refusal);
  };
  globalThis.load = (key) => {
    if (typeof key !== 'string' || key.length === 0 || key.length > ${limits.maxStoreKeyLength}) {
      throw new TypeError('store key must be a non-empty string of at most ${limits.maxStoreKeyLength} characters');
    }
    const json = __loadSink(key);
    return json === undefined ? undefined : __parse(json);
  };
  globalThis.__ptcDecodeForHost = __decode;
  globalThis.__ptcEncodeResultForHost = (value) => {
    if (value === undefined) return undefined;
    const json = __stringify(value);
    return typeof json === 'string' ? json : undefined;
  };
})()
`

  const evaluate = (source, fileName) => {
    const evaluated = context.evalCode(source, fileName)
    if ('value' in evaluated) return evaluated.value
    const failure = evaluated.error
    const message = failure === undefined ? 'QuickJS evaluation failed' : guestErrorText(context.dump(failure))
    failure?.dispose()
    throw new Error(message)
  }

  let result
  try {
    measure(() => { evaluate(setupScript, 'ptc_setup.js').dispose() })
    decodeHandle = context.getProp(context.global, '__ptcDecodeForHost')
    encodeHandle = context.getProp(context.global, '__ptcEncodeResultForHost')
    measure(() => {
      evaluate(
        'delete globalThis.__ptcDecodeForHost; delete globalThis.__ptcEncodeResultForHost;',
        'ptc_setup.js',
      ).dispose()
    })

    const wrapped = `(async () => {\n${code}\n})()`
    rootHandle = measure(() => evaluate(wrapped, 'run_code.js'))
    const rootResult = context.resolvePromise(rootHandle)
    pump()
    const resolved = await Promise.race([rootResult, stopPromise])
    if (aborted) throw new Error('QuickJS execution aborted')
    if (timedOut) throw new Error('QuickJS compute budget exceeded')
    const valueHandle = 'value' in resolved
      ? resolved.value
      : (() => {
          const failure = resolved.error
          const message = failure === undefined ? 'QuickJS program failed' : guestErrorText(context.dump(failure))
          failure?.dispose()
          throw new Error(message)
        })()
    let valueJson
    try {
      const encoded = context.callFunction(encodeHandle, context.undefined, valueHandle)
      if ('value' in encoded) {
        const encodedHandle = encoded.value
        try {
          const type = context.typeof(encodedHandle)
          if (type === 'string') valueJson = context.getString(encodedHandle)
          else if (type === 'undefined') valueJson = undefined
          else throw new Error('run_code return value is not JSON-serializable')
        } finally {
          encodedHandle.dispose()
        }
      } else {
        const failure = encoded.error
        const message = failure === undefined ? 'return value encoding failed' : guestErrorText(context.dump(failure))
        failure?.dispose()
        throw new Error(`run_code return value is not JSON-serializable: ${message}`)
      }
    } finally {
      valueHandle.dispose()
    }
    result = {
      ok: true,
      valueJson,
      logs,
      logsTruncated,
      storedKeys: [...writeKeys],
      toolCalls,
      elapsedMs: Math.round(currentComputeMs()),
    }
  } catch (error) {
    const message = errorText(error)
    let code = 'guest_error'
    if (aborted || input.signal?.aborted) code = 'aborted'
    else if (timedOut || currentComputeMs() >= limits.maxComputeMs) code = 'timeout'
    else if (/out of memory|memory limit|allocation/i.test(message)) code = 'memory_limit'
    result = {
      ok: false,
      error: { code, message },
      logs,
      logsTruncated,
      storedKeys: [...writeKeys],
      toolCalls,
      elapsedMs: Math.round(currentComputeMs()),
    }
  } finally {
    if (input.signal !== undefined) input.signal.removeEventListener('abort', onAbort)
    stopped = true
    for (const timer of timers.values()) {
      clearTimeout(timer.timeout)
      if (timer.deferred?.alive) timer.deferred.dispose()
    }
    timers.clear()
    for (const deferred of pending.values()) {
      if (deferred.alive) deferred.dispose()
    }
    pending.clear()
    for (const handle of [rootHandle, decodeHandle, encodeHandle]) {
      try {
        if (handle?.alive) handle.dispose()
      } catch {
        // Teardown is best effort after an already-produced result.
      }
    }
    try {
      context.dispose()
    } catch (error) {
      input.onRuntimeDisposeFailed?.({ code: 'context_dispose_failed', message: shortDisposeMessage(error) })
    }
    try {
      runtime.dispose()
    } catch (error) {
      input.onRuntimeDisposeFailed?.({ code: 'runtime_dispose_failed', message: shortDisposeMessage(error) })
    }
  }
  return { ...result, wallMs: Date.now() - startedAt }
}

/**
 * Reusable sandbox pool with lifecycle tracking: one fresh QuickJS runtime per
 * run, active runs aborted on dispose, and stats exposed for verification.
 */
export class QuickJsSandboxPool {
  /**
   * @param {object} [options]
   * @param {number} [options.maxHeapBytes]
   * @param {number} [options.maxComputeMs]
   * @param {number} [options.maxToolCalls]
   * @param {number} [options.maxStoreKeyLength]
   * @param {number} [options.maxStoreBytes]
   * @param {number} [options.maxOutputBytes]
   * @param {object} [options.quickJs]
   * @param {() => Promise<object>} [options.getQuickJs]
   */
  constructor(options = {}) {
    this.limits = normalizeLimits(options)
    this.quickJs = options.quickJs
    this.getQuickJs = options.getQuickJs
    this.active = new Set()
    this.totalRuns = 0
    this.finishedRuns = 0
    this.disposed = false
  }

  get activeCount() { return this.active.size }
  get stats() {
    return {
      active: this.active.size,
      totalRuns: this.totalRuns,
      finishedRuns: this.finishedRuns,
      disposed: this.disposed,
    }
  }

  /** Abort every active run and refuse future runs. */
  dispose(reason = 'QuickJS sandbox disposed') {
    if (this.disposed) return
    this.disposed = true
    for (const token of this.active) token.controller.abort(new Error(reason))
  }

  /** Run one program under this pool's limits and lifecycle. */
  async run(input) {
    if (this.disposed) throw new Error('QuickJS sandbox pool is disposed')
    const controller = new AbortController()
    const external = input?.signal
    const forward = () => controller.abort(external?.reason)
    if (external?.aborted) controller.abort(external.reason)
    else external?.addEventListener('abort', forward, { once: true })
    const token = { controller }
    this.active.add(token)
    this.totalRuns += 1
    try {
      return await runQuickJsProgram({
        ...input,
        maxHeapBytes: input?.maxHeapBytes ?? this.limits.maxHeapBytes,
        maxComputeMs: input?.maxComputeMs ?? this.limits.maxComputeMs,
        maxToolCalls: input?.maxToolCalls ?? this.limits.maxToolCalls,
        maxStoreKeyLength: input?.maxStoreKeyLength ?? this.limits.maxStoreKeyLength,
        maxStoreBytes: input?.maxStoreBytes ?? this.limits.maxStoreBytes,
        maxOutputBytes: input?.maxOutputBytes ?? this.limits.maxOutputBytes,
        signal: controller.signal,
      }, {
        quickJs: this.quickJs,
        getQuickJs: this.getQuickJs,
      })
    } finally {
      external?.removeEventListener('abort', forward)
      this.active.delete(token)
      this.finishedRuns += 1
    }
  }
}
