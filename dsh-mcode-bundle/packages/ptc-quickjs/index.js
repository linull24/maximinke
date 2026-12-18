/**
 * dsh-plugin-mcode-ptc-quickjs — Step 3 programmatic tool-calling for dsh.
 *
 * Folds the model-visible tool view into one reversible `run_code` entry,
 * runs programs in a QuickJS Wasm sandbox, routes every sandbox tool call
 * back through dsh's complete tool pipeline via `ctx.tools.execute()`, and
 * persists `store` values as ignorable `plugin:mcode/ptc-store` session
 * records so cold resume/replay rebuilds the store.
 *
 * dsh 0.3 reserves the tool name `run_code`: `ctx.tools.register()` refuses
 * it and `tools.restrict()` cannot name it. This plugin therefore uses the
 * public reversible `ctx.tools.setHosts()` seam: it installs an execution
 * host registry whose model-visible entries are only the derived `run_code`
 * definition (with compact TypeScript signatures for every visible native
 * tool), while `get()` still resolves the underlying native definitions for
 * nested pipeline execution. Unloading removes the host registry, so the
 * original `ctx.tools` registrations and native JSON Schema schemas return
 * untouched. The derived view is snapshotted per Turn (same Turn boundary as
 * `mcodePrefixFreeze`), so mid-Turn tool hot-plugs stay hidden and a new
 * Turn refreshes the compiled signatures.
 */

import { appendFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { compileToolSignatures } from './src/signature.js'
import { QuickJsSandboxPool } from './src/sandbox.js'
import {
  buildStoreRecordPayload,
  reconstructStoreState,
  MCODE_PTC_STORE_EVENT,
  MCODE_PTC_STORE_RECORD,
  validateStoreWrite,
} from './src/store-state.js'

export const name = 'dsh-plugin-mcode-ptc-quickjs'
export const inject = ['tools', 'mcodePrefixFreeze']
export { MCODE_PTC_STORE_EVENT, MCODE_PTC_STORE_RECORD }

/** Symbol carrying the allowed native tool names of one frozen view entry. */
const ALLOWED_TOOLS = Symbol('mcode.ptc.allowedTools')

const RUN_CODE_NAME = 'run_code'

function natural(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function normalizeConfig(config = {}) {
  return {
    enabled: config?.enabled !== false,
    probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '',
    timeoutMs: natural(config?.timeoutMs, 5000) || 5000,
    memoryLimitBytes: natural(config?.memoryLimitBytes, 32 * 1024 * 1024) || 32 * 1024 * 1024,
    maxToolCalls: natural(config?.maxToolCalls, 100),
    maxStoreKeyLength: natural(config?.maxStoreKeyLength, 128) || 128,
    maxStoreBytes: natural(config?.maxStoreBytes, 64 * 1024),
    maxOutputBytes: natural(config?.maxOutputBytes, 64 * 1024),
    maxProgramChars: natural(config?.maxProgramChars, 64 * 1024) || 64 * 1024,
    maxReturnTypeChars: natural(config?.maxReturnTypeChars, 80),
  }
}

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Verification diagnostics must never break plugin activation or a turn.
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function turnKeyFromBoundary(ctx, session) {
  const boundary = ctx.get('agents')?.turnBoundaryOf?.(session)
  if (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined) {
    return boundary.openTurnStartSeq
  }
  const events = session.snapshotEvents?.() ?? []
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === 'turn/start') return events[index].seq
  }
  if (boundary?.lastTurn !== undefined) return 'turn:' + String(boundary.lastTurn)
  return null
}

function sessionScope(scope) {
  if (scope === null || typeof scope !== 'object') return { session: undefined, sessionId: undefined }
  const session = scope.session
  const sessionId = session?.id !== undefined ? String(session.id) : scope.id !== undefined ? String(scope.id) : undefined
  return { session, sessionId }
}

function contentText(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function renderProgramOutput(sandbox, maxChars) {
  const parts = []
  if (Array.isArray(sandbox.logs) && sandbox.logs.length > 0) parts.push(sandbox.logs.join('\n'))
  if (sandbox.valueJson !== undefined) {
    let rendered = sandbox.valueJson
    try {
      const parsed = JSON.parse(sandbox.valueJson)
      if (typeof parsed === 'string') rendered = parsed
    } catch {
      // Keep the encoded JSON text when parsing fails.
    }
    parts.push(rendered)
  }
  if (parts.length === 0) parts.push('No return value.')
  if (sandbox.logsTruncated === true) parts.push('[program output truncated]')
  let text = parts.join('\n')
  if (text.length > maxChars) {
    text = text.slice(0, maxChars) + '\n[result truncated]'
  }
  return text
}

function runCodeDescription(cfg, sdkText) {
  return [
    'Execute an async JavaScript program in an isolated QuickJS Wasm sandbox. ' +
      'Arguments: `code` is the body of an async function (top-level `await` and `return` work; ' +
      '`console.log(...)` or `inspect(...)` prints output), and `description` is a short summary.',
    'Inside the program:',
    '- Call host tools as `await tools.<name>(args)`; exotic names use `tools["my-tool"](args)`. ' +
      'Every call is dispatched through dsh\'s complete tool pipeline (pre-execute policy, file guards, ' +
      'approval, execute, post-execute, result). Failed calls reject with an Error; catch them to continue.',
    '- Persist values across run_code calls in this session with `store(key, value, desc?)` and read them ' +
      'back with `load(key)`. Values must be lossless JSON; writes commit with the tool result as session state.',
    `- Sandbox limits: timeout ${cfg.timeoutMs}ms compute, heap ${cfg.memoryLimitBytes} bytes, up to ${cfg.maxToolCalls} tool calls.`,
    '',
    'Available tool bindings (compact TypeScript signatures; argument and output schemas are authoritative at call time):',
    sdkText,
  ].join('\n')
}

/** Build one frozen derived `run_code` ToolDefinition for a visible tool set. */
function createRunCodeDefinition(options) {
  const { cfg, baseDefinitions, allowedNames, ctxState, execRuntime } = options
  const sdkSchemas = baseDefinitions.map((definition) => ({
    name: definition.name,
    description: definition.description ?? '',
    parameters: definition.parameters ?? { type: 'object', properties: {} },
    output: definition.output?.schema,
  }))
  const sdkText = compileToolSignatures(sdkSchemas, { maxReturnTypeChars: cfg.maxReturnTypeChars })
  const description = runCodeDescription(cfg, sdkText)
  const definition = defineTool({
    name: RUN_CODE_NAME,
    description,
    parameters: {
      code: {
        type: 'string',
        required: true,
        description: 'The program: the body of an async JavaScript function executed in QuickJS Wasm.',
      },
      description: {
        type: 'string',
        required: true,
        description: 'Clear, concise summary of what this program does in active voice (5-10 words).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          logs: { type: 'array', required: true, items: { type: 'string' } },
          stored: { type: 'array', required: true, items: { type: 'string' } },
          truncated: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    timeoutMs: cfg.timeoutMs,
    async execute(args, exec) {
      return await execRuntime.run({ cfg, allowedNames, args, exec })
    },
  })
  // The pipeline reads the model's args through defineTool; expose the frozen
  // allowed set on the definition for diagnostics and defensive lookup.
  Object.defineProperty(definition, ALLOWED_TOOLS, {
    value: [...allowedNames],
    enumerable: false,
    configurable: false,
  })
  return definition
}

/**
 * Mount the PTC QuickJS view. All state and listeners are owned by one
 * ctx.effect(); its disposer removes the host registry, aborts active
 * sandboxes, and clears Turn views.
 * @param {object} ctx - Cordis plugin context.
 * @param {object} [config] - plugin config.
 */
export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const pool = new QuickJsSandboxPool({
    maxHeapBytes: cfg.memoryLimitBytes,
    maxComputeMs: cfg.timeoutMs,
    maxToolCalls: cfg.maxToolCalls,
    maxStoreKeyLength: cfg.maxStoreKeyLength,
    maxStoreBytes: cfg.maxStoreBytes,
    maxOutputBytes: cfg.maxOutputBytes,
  })
  const views = new Map()
  const stagedByCallId = new Map()
  const activeRuns = new Set()
  const sourceRef = { current: undefined }
  const ownEntries = new Map()
  let disposed = false
  let nestedCallCounter = 0

  writeProbe(cfg.probeFile, {
    event: 'apply',
    enabled: cfg.enabled,
    timeoutMs: cfg.timeoutMs,
    memoryLimitBytes: cfg.memoryLimitBytes,
    maxToolCalls: cfg.maxToolCalls,
  })

  const toolsService = () => ctx.get('tools')

  const invalidateSession = (sessionId, reason) => {
    if (!views.has(sessionId)) return
    views.delete(sessionId)
    writeProbe(cfg.probeFile, { event: 'view-invalidated', sessionId, reason })
  }

  const buildView = (scope) => {
    const { session, sessionId } = sessionScope(scope)
    const source = sourceRef.current
    const baseDefinitions = (source?.getAll?.(scope) ?? [])
      .filter((definition) => definition !== null && typeof definition === 'object'
        && typeof definition.name === 'string' && definition.name !== RUN_CODE_NAME)
    const allowedNames = new Set(baseDefinitions.map((definition) => definition.name))
    const entry = createRunCodeDefinition({
      cfg,
      baseDefinitions,
      allowedNames,
      ctxState: { ctx },
      execRuntime: {
        run: (runInput) => executeRunCode(runInput),
      },
    })
    const turnKey = session !== undefined ? turnKeyFromBoundary(ctx, session) : null
    const view = {
      sessionId,
      turnKey,
      entry,
      toolNames: [...allowedNames].sort(),
      signatureChars: entry.description.length,
      createdAt: Date.now(),
    }
    views.set(sessionId ?? '__global__', view)
    writeProbe(cfg.probeFile, {
      event: 'view-snapshot',
      sessionId: sessionId ?? null,
      turnKey: typeof turnKey === 'number' ? turnKey : turnKey === null ? null : String(turnKey),
      toolCount: baseDefinitions.length,
      toolNames: view.toolNames,
      descriptionChars: entry.description.length,
      parameterSchemaChars: JSON.stringify(entry.parameters).length,
      baselineJsonSchemaChars: JSON.stringify(baseDefinitions.map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }))).length,
    })
    return view
  }

  const getView = (scope) => {
    const { session, sessionId } = sessionScope(scope)
    const mapKey = sessionId ?? '__global__'
    const turnKey = session !== undefined ? turnKeyFromBoundary(ctx, session) : null
    const cached = views.get(mapKey)
    if (cached !== undefined && cached.turnKey === turnKey && cached.sessionId === sessionId) return cached
    if (cached !== undefined) views.delete(mapKey)
    return buildView(scope)
  }

  const hostRegistry = {
    register(tool) {
      const toolName = tool?.name
      if (typeof toolName !== 'string') throw new TypeError('tool name must be a string')
      if (ownEntries.has(toolName)) throw new Error('tool "' + toolName + '" is already registered in the PTC host registry')
      ownEntries.set(toolName, tool)
      return () => { if (ownEntries.get(toolName) === tool) ownEntries.delete(toolName) }
    },
    include(registry) {
      sourceRef.current = registry
      return () => { if (sourceRef.current === registry) sourceRef.current = undefined }
    },
    get(toolName, scope) {
      if (toolName === RUN_CODE_NAME) return getView(scope).entry
      if (ownEntries.has(toolName)) return ownEntries.get(toolName)
      return sourceRef.current?.get?.(toolName, scope)
    },
    getAll(scope) {
      return [getView(scope).entry]
    },
  }

  const dispatchNestedTool = async ({ exec, allowedNames, name, argsJson }) => {
    if (!allowedNames.has(name)) throw new Error('Tool is not available in this run_code view: ' + name)
    if (typeof argsJson !== 'string') throw new Error('Tool arguments must be a JSON string')
    // Validate lossless JSON arguments before entering the pipeline.
    let parsed
    try {
      parsed = JSON.parse(argsJson)
    } catch (error) {
      throw new Error('Tool arguments are not valid JSON: ' + errorMessage(error))
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Tool arguments must be a JSON object')
    }
    const tools = toolsService()
    if (tools === undefined) throw new Error('dsh tools service is unavailable')
    const callId = 'ptc-' + String(exec.callId ?? 'call') + '-' + String(++nestedCallCounter)
    const sessionId = exec.agent?.session?.id === undefined ? null : String(exec.agent.session.id)
    writeProbe(cfg.probeFile, {
      event: 'nested-dispatch',
      sessionId,
      callId,
      toolName: name,
      argsChars: argsJson.length,
    })
    let batch
    try {
      // Full pipeline re-entry: pre-execute policy, monotonic guards, approval
      // (inside tool bodies where applicable), execute wrappers, post-execute,
      // and tools/result observers all run via ctx.tools.execute().
      batch = await tools.execute({
        calls: [{ type: 'tool-call', id: callId, name, arguments: argsJson }],
        signal: exec.signal,
        agent: exec.agent,
      })
    } catch (error) {
      writeProbe(cfg.probeFile, {
        event: 'nested-result',
        sessionId,
        callId,
        toolName: name,
        ok: false,
        error: errorMessage(error).slice(0, 240),
      })
      throw new Error('Tool "' + name + '" failed in pipeline: ' + errorMessage(error))
    }
    const outcome = batch?.results?.[0]?.result
    if (outcome === undefined) {
      writeProbe(cfg.probeFile, { event: 'nested-result', sessionId, callId, toolName: name, ok: false, error: 'no result' })
      throw new Error('Tool "' + name + '" returned no pipeline result')
    }
    if (outcome.isError === true) {
      const message = contentText(outcome.content) || ('tool "' + name + '" failed')
      writeProbe(cfg.probeFile, {
        event: 'nested-result',
        sessionId,
        callId,
        toolName: name,
        ok: false,
        isError: true,
        textChars: message.length,
        errorCode: outcome.error?.code ?? null,
        contentPreview: message.slice(0, 240),
      })
      throw new Error(message)
    }
    const value = outcome.value
    const resultJson = value === undefined ? 'null' : JSON.stringify(value)
    writeProbe(cfg.probeFile, {
      event: 'nested-result',
      sessionId,
      callId,
      toolName: name,
      ok: true,
      isError: false,
      resultChars: resultJson.length,
    })
    return resultJson
  }

  const executeRunCode = async ({ cfg: runCfg, allowedNames, args, exec }) => {
    const session = exec?.agent?.session ?? undefined
    const sessionId = session?.id === undefined ? null : String(session.id)
    const code = typeof args?.code === 'string' ? args.code : ''
    if (code.length === 0) throw new Error('run_code requires a non-empty code body')
    if (code.length > runCfg.maxProgramChars) {
      throw new Error('run_code program exceeds the ' + String(runCfg.maxProgramChars) + '-character limit')
    }
    const storeMap = session === undefined
      ? new Map()
      : reconstructStoreState(session.snapshotEvents())
    const writes = []
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(exec?.signal?.reason)
    if (exec?.signal?.aborted) controller.abort(exec.signal.reason)
    else exec?.signal?.addEventListener('abort', forwardAbort, { once: true })
    const active = { sessionId, controller }
    activeRuns.add(active)
    let sandbox
    try {
      sandbox = await pool.run({
        code,
        toolNames: [...allowedNames],
        signal: controller.signal,
        maxComputeMs: runCfg.timeoutMs,
        maxHeapBytes: runCfg.memoryLimitBytes,
        maxToolCalls: runCfg.maxToolCalls,
        maxStoreKeyLength: runCfg.maxStoreKeyLength,
        maxStoreBytes: runCfg.maxStoreBytes,
        maxOutputBytes: runCfg.maxOutputBytes,
        loadValue: (key) => storeMap.get(key),
        storeValue: (key, valueJson, desc) => {
          const refusal = validateStoreWrite({
            key,
            valueJson,
            desc,
            maxKeyLength: runCfg.maxStoreKeyLength,
            maxBytes: runCfg.maxStoreBytes,
          })
          if (refusal !== undefined) throw new Error(refusal)
          storeMap.set(key, valueJson)
          writes.push({ key, ...(desc === undefined ? {} : { desc }) })
        },
        callTool: async ({ name, argsJson }) => {
          return await dispatchNestedTool({ exec, allowedNames, name, argsJson })
        },
        onRuntimeDisposeFailed: (diagnostic) => {
          writeProbe(cfg.probeFile, {
            event: 'runtime-dispose-diagnostic',
            sessionId,
            ...diagnostic,
          })
        },
      })
    } finally {
      exec?.signal?.removeEventListener('abort', forwardAbort)
      activeRuns.delete(active)
    }
    const callId = String(exec?.callId ?? '')
    writeProbe(cfg.probeFile, {
      event: 'run-result',
      sessionId,
      callId,
      ok: sandbox.ok,
      errorCode: sandbox.ok ? null : sandbox.error?.code ?? null,
      errorMessage: sandbox.ok ? null : String(sandbox.error?.message ?? '').slice(0, 240),
      logs: sandbox.logs?.length ?? 0,
      storedKeys: sandbox.storedKeys ?? [],
      toolCalls: sandbox.toolCalls ?? 0,
      elapsedMs: sandbox.elapsedMs ?? 0,
      wallMs: sandbox.wallMs ?? 0,
      quickJsStats: pool.stats,
    })
    if (session !== undefined && writes.length > 0) {
      stagedByCallId.set(callId, {
        session,
        callId,
        writes: [...writes],
        entries: new Map(storeMap),
      })
    }
    if (!sandbox.ok) {
      throw new Error('run_code failed (' + String(sandbox.error?.code ?? 'error') + '): ' + String(sandbox.error?.message ?? 'unknown error'))
    }
    const text = renderProgramOutput(sandbox, runCfg.maxOutputBytes)
    return {
      text,
      logs: sandbox.logs ?? [],
      stored: sandbox.storedKeys ?? [],
      truncated: sandbox.logsTruncated === true || text.endsWith('[result truncated]'),
    }
  }

  ctx.effect(function* () {
    if (cfg.enabled) {
      yield ctx.tools.setHosts(hostRegistry)
    }
    yield ctx.on('session/event', (session, event) => {
      if (event?.type === 'turn/start' && session?.id !== undefined) {
        invalidateSession(String(session.id), 'turn-start')
      }
    })
    yield ctx.on('session/disposed', (session) => {
      if (session?.id === undefined) return
      const sessionId = String(session.id)
      invalidateSession(sessionId, 'session-disposed')
      for (const active of [...activeRuns]) {
        if (active.sessionId === sessionId) active.controller.abort(new Error('session disposed'))
      }
      // Drop staged writes whose session is gone; no durable append target remains.
      for (const [callId, stage] of [...stagedByCallId]) {
        if (stage.session?.id !== undefined && String(stage.session.id) === sessionId) stagedByCallId.delete(callId)
      }
    })
    yield ctx.on('tools/post-execute', async (exec, _result, next) => {
      let decision
      try {
        decision = await next()
      } finally {
        const callId = String(exec?.callId ?? '')
        const stage = stagedByCallId.get(callId)
        if (stage !== undefined) {
          stagedByCallId.delete(callId)
          const session = stage.session ?? exec?.agent?.session
          if (session !== undefined && stage.writes.length > 0) {
            const payload = buildStoreRecordPayload({
              callId: stage.callId,
              entries: stage.entries,
              writes: stage.writes,
            })
            try {
              const seq = appendPluginRecord(session, MCODE_PTC_STORE_RECORD, payload)
              writeProbe(cfg.probeFile, {
                event: 'store-persisted',
                sessionId: session.id === undefined ? null : String(session.id),
                callId: stage.callId,
                recordType: MCODE_PTC_STORE_RECORD,
                logicalEvent: MCODE_PTC_STORE_EVENT,
                recordSeq: seq,
                keys: [...stage.entries.keys()],
                entriesCount: stage.entries.size,
                writes: stage.writes.map((write) => write.key),
              })
            } catch (error) {
              writeProbe(cfg.probeFile, {
                event: 'store-persist-failed',
                sessionId: session.id === undefined ? null : String(session.id),
                callId: stage.callId,
                reason: errorMessage(error),
              })
              throw error
            }
          }
        }
      }
      return decision
    })
    yield () => {
      if (disposed) return
      disposed = true
      const statsBefore = pool.stats
      pool.dispose('dsh-plugin-mcode-ptc-quickjs unloaded')
      for (const active of [...activeRuns]) {
        try {
          active.controller.abort(new Error('dsh-plugin-mcode-ptc-quickjs unloaded'))
        } catch {
          // Already aborted.
        }
      }
      const viewsBefore = views.size
      views.clear()
      stagedByCallId.clear()
      ownEntries.clear()
      sourceRef.current = undefined
      writeProbe(cfg.probeFile, {
        event: 'dispose',
        activeRunsBeforeDispose: activeRuns.size,
        remainingActiveRuns: activeRuns.size,
        viewsBeforeClear: viewsBefore,
        remainingViews: views.size,
        remainingStaged: stagedByCallId.size,
        pool: statsBefore,
        poolAfter: pool.stats,
      })
    }
  }, 'dsh-plugin-mcode-ptc-quickjs reversible effects')
}
