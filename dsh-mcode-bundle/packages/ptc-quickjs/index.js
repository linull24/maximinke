/**
 * dsh-plugin-ptc-quickjs — Step 3 programmatic tool-calling for dsh.
 *
 * Folds the model-visible tool view into one reversible `run_code` entry,
 * runs programs in a QuickJS Wasm sandbox, routes every sandbox tool call
 * back through dsh's complete tool pipeline via `ctx.tools.execute()`, and
 * persists `store` values as ignorable `plugin:ptc-quickjs/ptc-store` session
 * records so cold resume/replay rebuilds the store.
 *
 * dsh 0.4 still reserves the tool name `run_code`: `ctx.tools.register()`
 * refuses it and `tools.restrict()` cannot name it. This plugin therefore
 * uses the public reversible `ctx.tools.setHosts()` seam: it installs an
 * execution host registry whose model-visible entries are the derived
 * `run_code` definition plus visible top-level control tools
 * (ask_user_question, skill, search_tools, direct user-interaction tools and
 * goal/feature controls), matching official upstream PTC. Ordinary native
 * tools stay inline in the folded `run_code` view with compact TypeScript
 * signatures, while `get()` still resolves the underlying native definitions
 * for nested pipeline execution. Unloading removes the host registry, so the
 * original `ctx.tools` registrations and native JSON Schema schemas return
 * untouched. The derived view is snapshotted per Turn (same Turn boundary as
 * `prefixFreeze`), so mid-Turn ordinary tool hot-plugs stay hidden and a new
 * Turn refreshes the compiled signatures. Native tools are always preserved
 * in the folded view, and tool-activation records refresh the view within the
 * same Turn so activated hits are callable on the next model step.
 *
 * dsh 0.4 migration notes:
 * - `tools.getRegistration(name, scope)` is now public for wrappers that read
 *   the scope-visible registration without asking a root to expose it. This
 *   plugin's host registry gets the underlying entries through the source
 *   registry handed to `include()` by `setHosts()`, which already resolves
 *   scope registrations and inclusions, so it needs no extra `ctx.tools` read
 *   (reading `ctx.tools` from a host registry is forbidden by 0.4).
 * - `ToolStep` declarations pin exact entry object identities for model-direct
 *   calls. The host view is cached per Turn and rebuilt only after a step
 *   boundary, so `ToolStep.capture()` sees the same `run_code` entry that a
 *   later model call resolves. Nested program calls run through
 *   `ctx.tools.execute()` without a `toolStep` because child tools are folded
 *   bindings, not top-level declarations; 0.4's official PTC registry instead
 *   uses its own `ToolExecutionPipeline` with `parent`/`toolStep`. This plugin
 *   keeps the `ctx.tools.execute()` path (and does not forward `parent` or
 *   remote host targets) as a documented host-view boundary.
 * - `AssembleContext` now carries `session` and `toolStep`; prompt guidance
 *   reads the assembly's `toolStep.agent` first so it sees the same step view.
 * - Session state reads in this module still call `snapshotEvents()` (0.4
 *   keeps existing logic usable though new production calls are deprecated);
 *   no new synchronous Session read is introduced here.
 */

import { appendFileSync } from 'node:fs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { buildRunCodeDescription } from './src/description.js'
import {
  buildPtcSystemGuidance,
  PTC_GUIDANCE_SECTION_NAME,
  PTC_GUIDANCE_SECTION_ORDER,
} from './src/guidance.js'
import { isActivatedDeferredDefinition, partitionToolView, viewInvalidationReason } from './src/view-policy.js'
import { QuickJsSandboxPool } from './src/sandbox.js'
import {
  buildStoreRecordPayload,
  reconstructStoreState,
  PTC_STORE_EVENT,
  PTC_STORE_RECORD,
  validateStoreWrite,
} from './src/store-state.js'
import {
  formatBackgroundHandleText,
  normalizeBackgroundConfig,
  PtcBackgroundManager,
} from './src/background.js'

export const name = 'dsh-plugin-ptc-quickjs'
export const inject = ['tools', 'prefixFreeze']
export { PTC_STORE_EVENT, PTC_STORE_RECORD }

/** Symbol carrying the allowed native tool names of one frozen view entry. */
const ALLOWED_TOOLS = Symbol('ptc.allowedTools')

const RUN_CODE_NAME = 'run_code'

function natural(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback
}

function normalizeConfig(config = {}) {
  const background = normalizeBackgroundConfig(config)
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
    autoBackgroundAfterMs: background.autoBackgroundAfterMs,
    autoBackgroundMonitorTtlMs: background.autoBackgroundMonitorTtlMs,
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
  // 0.4 keeps the `agents` service and its turnBoundary projection; the raw
  // event scan remains only as a fallback for lightweight test sessions.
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
  // 0.4 AssembleContext provides `session` directly and Agent scopes carry
  // `agent.session`; also tolerate a bare Session carrier (id + events) so
  // prompt diagnostics can still resolve the Turn view.
  const direct = scope.session === undefined && scope.id !== undefined
    && (typeof scope.snapshotEvents === 'function' || typeof scope.readEvents === 'function')
  const session = scope.session ?? (direct ? scope : undefined)
  const sessionId = session?.id !== undefined ? String(session.id)
    : scope.id !== undefined && scope.session === undefined ? String(scope.id) : undefined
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

/** Build one frozen derived `run_code` ToolDefinition for a visible tool set. */
function createRunCodeDefinition(options) {
  const { cfg, baseDefinitions, controlToolNames, allowedNames, unavailableTools, ctxState, execRuntime } = options
  const description = buildRunCodeDescription(cfg, baseDefinitions, { controlToolNames })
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
    // With auto-background enabled, the wall-clock deadline must not be clamped
    // by dsh's tool-call timeout policy at the compute budget; the one-shot
    // auto-background timer owns the wall budget instead. Disabled keeps the
    // original declaration.
    ...(cfg.autoBackgroundAfterMs > 0 ? {} : { timeoutMs: cfg.timeoutMs }),
    async execute(args, exec) {
      return await execRuntime.run({ cfg, allowedNames, unavailableTools, args, exec })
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
  const backgroundManager = new PtcBackgroundManager({
    ctx,
    cfg: {
      autoBackgroundAfterMs: cfg.autoBackgroundAfterMs,
      autoBackgroundMonitorTtlMs: cfg.autoBackgroundMonitorTtlMs,
    },
    probe: (record) => writeProbe(cfg.probeFile, record),
  })
  const pool = new QuickJsSandboxPool({
    maxHeapBytes: cfg.memoryLimitBytes,
    maxComputeMs: cfg.timeoutMs,
    maxToolCalls: cfg.maxToolCalls,
    maxStoreKeyLength: cfg.maxStoreKeyLength,
    maxStoreBytes: cfg.maxStoreBytes,
    maxOutputBytes: cfg.maxOutputBytes,
  })
  const views = new Map()
  const pendingViewRefresh = new Set()
  const stagedByCallId = new Map()
  const activeRuns = new Set()
  const sourceRef = { current: undefined }
  const seamRef = { current: undefined }
  const ownEntries = new Map()
  let disposed = false
  let nestedCallCounter = 0

  writeProbe(cfg.probeFile, {
    event: 'apply',
    enabled: cfg.enabled,
    timeoutMs: cfg.timeoutMs,
    memoryLimitBytes: cfg.memoryLimitBytes,
    maxToolCalls: cfg.maxToolCalls,
    autoBackgroundAfterMs: cfg.autoBackgroundAfterMs,
    autoBackgroundMonitorTtlMs: cfg.autoBackgroundMonitorTtlMs,
    wallTimeoutEnforced: cfg.autoBackgroundAfterMs <= 0,
  })

  const toolsService = () => ctx.get('tools')

  const invalidateSession = (sessionId, reason) => {
    if (!views.has(sessionId)) return
    views.delete(sessionId)
    writeProbe(cfg.probeFile, { event: 'view-invalidated', sessionId, reason })
  }

  const invalidateAllViews = (reason) => {
    if (views.size === 0) return
    const cleared = [...views.keys()]
    views.clear()
    writeProbe(cfg.probeFile, { event: 'views-invalidated', reason, sessionKeys: cleared })
  }

  const buildView = (scope) => {
    const { session, sessionId } = sessionScope(scope)
    const source = sourceRef.current
    const turnKey = session !== undefined ? turnKeyFromBoundary(ctx, session) : null
    const rawDefinitions = (source?.getAll?.(scope) ?? [])
      .filter((definition) => definition !== null && typeof definition === 'object'
        && typeof definition.name === 'string' && definition.name !== RUN_CODE_NAME)
    let baseDefinitions = rawDefinitions
    let seamApplied = false
    let seamProviderIds = []
    let seamGeneration = null
    const seam = seamRef.current
    if (seam !== undefined && typeof seam.resolve === 'function') {
      try {
        const resolved = seam.resolve(rawDefinitions, { scope, session, sessionId, turnKey })
        baseDefinitions = Array.isArray(resolved) ? resolved : resolved.definitions
        seamApplied = true
        seamProviderIds = Array.isArray(resolved?.providerIds) ? [...resolved.providerIds] : []
        seamGeneration = resolved?.generation ?? null
      } catch (error) {
        writeProbe(cfg.probeFile, {
          event: 'tool-view-seam-failed',
          sessionId: sessionId ?? null,
          reason: errorMessage(error),
        })
        baseDefinitions = rawDefinitions
      }
    }
    // Official upstream keeps built-in/native tools inline even when deferred tool
    // search is active, and exposes control tools as top-level direct tools.
    const partition = partitionToolView(rawDefinitions, baseDefinitions)
    const { controlDefinitions, childDefinitions, restoredNativeTools } = partition
    const controlEntries = new Map(controlDefinitions.map((definition) => [definition.name, definition]))
    const allowedNames = new Set(childDefinitions.map((definition) => definition.name))
    // Activated deferred tools are callable inside run_code at runtime, but
    // upstream keeps the run_code declaration/SDK fixed inside a session window,
    // so only declared children build the description and compact signatures.
    const declaredChildDefinitions = childDefinitions.filter((definition) => !isActivatedDeferredDefinition(definition))
    const activatedRuntimeTools = childDefinitions
      .filter((definition) => isActivatedDeferredDefinition(definition))
      .map((definition) => definition.name)
      .sort()
    const controlToolNames = controlDefinitions.map((definition) => definition.name).sort()
    const unavailableTools = {}
    for (const name of controlToolNames) {
      unavailableTools[name] = 'is a top-level control tool in this turn; call it directly as top-level "' + name + '", not inside run_code.'
    }
    for (const definition of rawDefinitions) {
      if (allowedNames.has(definition.name) || Object.hasOwn(unavailableTools, definition.name)) continue
      unavailableTools[definition.name] = 'is not activated in this run_code view; use top-level search_tools to activate it for the next model step, then call tools.' + definition.name + ' on that step.'
    }
    const entry = createRunCodeDefinition({
      cfg,
      baseDefinitions: declaredChildDefinitions,
      controlToolNames,
      allowedNames,
      unavailableTools,
      ctxState: { ctx },
      execRuntime: {
        run: (runInput) => executeRunCode(runInput),
      },
    })
    const view = {
      sessionId,
      turnKey,
      entry,
      controlDefinitions,
      controlEntries,
      toolNames: [...allowedNames].sort(),
      declaredToolNames: declaredChildDefinitions.map((definition) => definition.name).sort(),
      activatedRuntimeTools,
      controlToolNames,
      topLevelToolNames: [RUN_CODE_NAME, ...controlToolNames].sort(),
      signatureChars: entry.description.length,
      createdAt: Date.now(),
    }
    views.set(sessionId ?? '__global__', view)
    writeProbe(cfg.probeFile, {
      event: 'view-snapshot',
      sessionId: sessionId ?? null,
      turnKey: typeof turnKey === 'number' ? turnKey : turnKey === null ? null : String(turnKey),
      toolCount: childDefinitions.length,
      rawToolCount: rawDefinitions.length,
      rawToolNames: rawDefinitions.map((definition) => definition.name).sort(),
      scopeKind: scope?.session !== undefined ? 'session-carrier' : 'other',
      scopeHasAgentMethods: typeof scope?.followup === 'function',
      controlToolCount: controlDefinitions.length,
      controlToolNames,
      topLevelToolNames: view.topLevelToolNames,
      seamApplied,
      seamProviderIds,
      seamGeneration,
      restoredNativeTools,
      toolNames: view.toolNames,
      declaredToolNames: view.declaredToolNames,
      activatedRuntimeTools: view.activatedRuntimeTools,
      descriptionChars: entry.description.length,
      parameterSchemaChars: JSON.stringify(entry.parameters).length,
      baselineJsonSchemaChars: JSON.stringify(rawDefinitions.map((definition) => ({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      }))).length,
      foldedRawJsonSchemaChars: JSON.stringify(childDefinitions.map((definition) => ({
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
      const view = getView(scope)
      if (toolName === RUN_CODE_NAME) return view.entry
      if (ownEntries.has(toolName)) return ownEntries.get(toolName)
      const control = view.controlEntries?.get(toolName)
      if (control !== undefined) return control
      return sourceRef.current?.get?.(toolName, scope)
    },
    getAll(scope) {
      const view = getView(scope)
      return [view.entry, ...view.controlDefinitions]
    },
  }

  const dispatchNestedTool = async ({ exec, allowedNames, name, argsJson, signal }) => {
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
        signal: signal ?? exec.signal,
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
        // 0.4 ToolFailure carries structured identity under `error.info.code`;
        // keep the flat legacy field as a fallback for older result doubles.
        errorCode: outcome.error?.info?.code ?? outcome.error?.code ?? null,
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

  const executeRunCode = async ({ cfg: runCfg, allowedNames, unavailableTools, args, exec }) => {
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
    const callId = String(exec?.callId ?? '')
    const writes = []
    const controller = new AbortController()
    const active = {
      sessionId,
      controller,
      session,
      callId,
      backgrounded: false,
      backgroundHandle: undefined,
      cancelReason: undefined,
    }
    const forwardAbort = () => {
      const reason = exec?.signal?.reason
      const text = reason instanceof Error
        ? reason.message
        : reason === undefined ? 'run_code aborted' : String(reason)
      active.cancelReason = active.cancelReason ?? text
      controller.abort(reason ?? new Error(text))
      if (active.backgrounded && active.backgroundHandle !== undefined) {
        void backgroundManager.cancelByHandle(active.backgroundHandle, text, { notify: true }).catch((error) => {
          writeProbe(cfg.probeFile, {
            event: 'auto-background-abort-cancel-error',
            sessionId,
            callId,
            reason: errorMessage(error),
          })
        })
      }
    }
    if (exec?.signal?.aborted) forwardAbort()
    else exec?.signal?.addEventListener('abort', forwardAbort, { once: true })
    activeRuns.add(active)
    let cleaned = false
    const cleanupActive = () => {
      if (cleaned) return
      cleaned = true
      exec?.signal?.removeEventListener('abort', forwardAbort)
      activeRuns.delete(active)
    }
    const sandboxPromise = pool.run({
      code,
      toolNames: [...allowedNames],
      unavailableTools,
      signal: controller.signal,
      maxComputeMs: runCfg.timeoutMs,
      maxHeapBytes: runCfg.memoryLimitBytes,
      maxToolCalls: runCfg.maxToolCalls,
      maxStoreKeyLength: runCfg.maxStoreKeyLength,
      maxStoreBytes: runCfg.maxStoreBytes,
      maxOutputBytes: runCfg.maxOutputBytes,
      loadValue: (key) => storeMap.get(key),
      storeValue: (key, valueJson, description) => {
        const refusal = validateStoreWrite({
          key,
          valueJson,
          desc: description,
          maxKeyLength: runCfg.maxStoreKeyLength,
          maxBytes: runCfg.maxStoreBytes,
        })
        if (refusal !== undefined) throw new Error(refusal)
        storeMap.set(key, valueJson)
        writes.push({ key, ...(description === undefined ? {} : { desc: description }) })
      },
      callTool: async ({ name, argsJson }) => {
        return await dispatchNestedTool({ exec, allowedNames, name, argsJson, signal: controller.signal })
      },
      onRuntimeDisposeFailed: (diagnostic) => {
        writeProbe(cfg.probeFile, {
          event: 'runtime-dispose-diagnostic',
          sessionId,
          ...diagnostic,
        })
      },
    })
    const completion = sandboxPromise.then(
      (sandbox) => ({ kind: 'sandbox', sandbox }),
      (error) => ({ kind: 'thrown', error }),
    )
    const finalizeBackground = async (raw, info) => {
      const sandbox = raw.kind === 'sandbox' ? raw.sandbox : undefined
      const thrownMessage = raw.kind === 'thrown' ? errorMessage(raw.error) : undefined
      if (session !== undefined && writes.length > 0) {
        try {
          const payload = buildStoreRecordPayload({
            callId,
            entries: storeMap,
            writes,
          })
          const seq = appendPluginRecord(session, PTC_STORE_RECORD, payload)
          writeProbe(cfg.probeFile, {
            event: 'store-persisted-background',
            sessionId,
            callId,
            recordType: PTC_STORE_RECORD,
            logicalEvent: PTC_STORE_EVENT,
            recordSeq: seq,
            keys: [...storeMap.keys()],
            entriesCount: storeMap.size,
            writes: writes.map((write) => write.key),
            mode: info?.mode ?? null,
          })
        } catch (error) {
          writeProbe(cfg.probeFile, {
            event: 'store-persist-failed-background',
            sessionId,
            callId,
            reason: errorMessage(error),
          })
        }
      }
      writeProbe(cfg.probeFile, {
        event: 'run-background-result',
        sessionId,
        callId,
        mode: info?.mode ?? null,
        ok: sandbox !== undefined && sandbox.ok === true,
        errorCode: sandbox === undefined
          ? 'thrown'
          : sandbox.ok ? null : sandbox.error?.code ?? null,
        errorMessage: sandbox === undefined
          ? String(thrownMessage ?? '').slice(0, 240)
          : sandbox.ok ? null : String(sandbox.error?.message ?? '').slice(0, 240),
        logs: sandbox?.logs?.length ?? 0,
        storedKeys: sandbox?.storedKeys ?? writes.map((write) => write.key),
        toolCalls: sandbox?.toolCalls ?? 0,
        elapsedMs: sandbox?.elapsedMs ?? 0,
        wallMs: sandbox?.wallMs ?? 0,
        quickJsStats: pool.stats,
      })
      if (sandbox === undefined) {
        const detail = 'run_code failed before completion: ' + String(thrownMessage ?? raw.error)
        if (active.cancelReason !== undefined) {
          const text = 'run_code background cancelled: ' + active.cancelReason
          return { status: 'killed', detail: active.cancelReason, text, result: text }
        }
        return { status: 'failed', detail, text: 'run_code background failure: ' + detail, result: detail }
      }
      if (!sandbox.ok) {
        const errorCode = String(sandbox.error?.code ?? 'error')
        const errorText = String(sandbox.error?.message ?? 'unknown error')
        if (active.cancelReason !== undefined || errorCode === 'aborted') {
          const reason = active.cancelReason ?? 'run_code aborted'
          const text = 'run_code background cancelled: ' + reason
          return { status: 'killed', detail: reason, text, result: text }
        }
        const detail = 'run_code failed (' + errorCode + '): ' + errorText
        return { status: 'failed', detail, text: 'run_code background failure: ' + detail, result: detail }
      }
      if (active.cancelReason !== undefined) {
        const text = 'run_code background cancelled: ' + active.cancelReason
        return { status: 'killed', detail: active.cancelReason, text, result: text }
      }
      const output = renderProgramOutput(sandbox, runCfg.maxOutputBytes)
      const text = 'run_code background result:\n' + output
      return {
        status: 'completed',
        detail: 'background run_code completed',
        text,
        result: output,
      }
    }
    const programDescription = typeof args?.description === 'string' && args.description.trim().length > 0
      ? args.description.trim().slice(0, 120)
      : 'run_code'
    let race
    try {
      race = await backgroundManager.awaitWithDeadline({
        completion,
        agent: exec?.agent,
        session,
        sessionId,
        controller,
        callId,
        rootCallId: String(exec?.rootCallId ?? callId),
        label: 'run_code: ' + programDescription,
        sourceType: 'ptc',
        outputLimitBytes: runCfg.maxOutputBytes,
        finalize: finalizeBackground,
        cleanup: cleanupActive,
        cancel: (reason) => {
          active.cancelReason = active.cancelReason ?? String(reason ?? 'background run_code cancelled')
          controller.abort(new Error(active.cancelReason))
        },
        onStarted: (handle) => {
          active.backgrounded = true
          active.backgroundHandle = handle
        },
      })
    } catch (error) {
      cleanupActive()
      throw error
    }
    if (race.backgrounded) {
      active.backgrounded = true
      const handle = race.handle
      writeProbe(cfg.probeFile, {
        event: 'run-backgrounded',
        sessionId,
        callId,
        mode: handle.mode,
        monitorId: handle.monitor_id,
        jobId: handle.job_id,
        timeoutMs: cfg.autoBackgroundAfterMs,
        ttlMs: handle.ttl_ms ?? null,
      })
      const text = formatBackgroundHandleText(handle, cfg.autoBackgroundAfterMs)
      return { text, logs: [], stored: [], truncated: false }
    }
    try {
      const raw = race.raw
      if (raw.kind === 'thrown') throw raw.error
      const sandbox = raw.sandbox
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
    } finally {
      cleanupActive()
    }
  }

  const guidanceExposureFor = (scope) => {
    try {
      const view = getView(scope)
      return { childToolNames: view.toolNames, controlToolNames: view.controlToolNames }
    } catch {
      const definitions = sourceRef.current?.getAll?.(scope) ?? []
      const childToolNames = definitions
        .map((definition) => definition?.name)
        .filter((toolName) => typeof toolName === 'string' && toolName !== RUN_CODE_NAME)
      return { childToolNames, controlToolNames: [] }
    }
  }

  ctx.effect(function* () {
    if (cfg.enabled) {
      // Align the system prompt with the actual PTC tool exposure: guidance is
      // generated from the child/control tools exposed in this view, so it never
      // claims a missing native tool is callable.
      const systemPrompt = ctx.get('systemPrompt')
      if (systemPrompt !== undefined && typeof systemPrompt.section === 'function') {
        yield systemPrompt.section({
          name: PTC_GUIDANCE_SECTION_NAME,
          order: PTC_GUIDANCE_SECTION_ORDER,
          interpolate: false,
          text: (assembly) => buildPtcSystemGuidance(
            // 0.4 AssembleContext carries toolStep and session directly; prefer
            // the step's agent so guidance matches that step's captured view.
            guidanceExposureFor(
              assembly?.toolStep?.agent ?? assembly?.agent ?? assembly?.scope ?? assembly?.session,
            ),
          ),
        })
      }
      yield ctx.tools.setHosts(hostRegistry)
      // Optional Consumer binding: the toolView Provider (Step 4
      // tool-search) must be active before this sub-fiber runs. When no
      // Provider is mounted, ptc keeps its Step 3 direct ctx.tools path.
      ctx.inject(['toolView'], (seamCtx) => {
        const service = seamCtx.get('toolView') ?? ctx.get('toolView')
        seamRef.current = service
        invalidateAllViews('tool-view-provider-ready')
        writeProbe(cfg.probeFile, {
          event: 'tool-view-seam-attached',
          providerCount: service?.providerCount ?? 0,
          providerIds: service?.providerIds?.() ?? [],
          generation: service?.generation ?? null,
        })
        let unsubscribe
        if (service !== undefined && typeof service.subscribe === 'function') {
          unsubscribe = service.subscribe((event) => {
            invalidateAllViews('tool-view-' + String(event?.type ?? 'changed'))
          })
        }
        seamCtx.effect(function* () {
          yield () => {
            if (typeof unsubscribe === 'function') unsubscribe()
            if (seamRef.current === service) {
              seamRef.current = undefined
              invalidateAllViews('tool-view-provider-removed')
              writeProbe(cfg.probeFile, { event: 'tool-view-seam-detached' })
            }
          }
        }, 'dsh-plugin-ptc-quickjs toolView consumer')
      })
      // Optional Consumer binding: Step 5A monitorRuntime is an enhancement, not
      // a prerequisite. Absence is also explicitly probed so verification can
      // prove core PTC runs without 5A and degrades to native ctx.jobs.
      ctx.inject(['monitorRuntime'], (seamCtx) => {
        const service = seamCtx.get('monitorRuntime') ?? ctx.get('monitorRuntime')
        writeProbe(cfg.probeFile, {
          event: 'background-monitor-seam-attached',
          hasStartTask: typeof service?.startTask === 'function',
          autoBackgroundAfterMs: cfg.autoBackgroundAfterMs,
        })
        seamCtx.effect(function* () {
          yield () => {
            writeProbe(cfg.probeFile, { event: 'background-monitor-seam-detached' })
          }
        }, 'dsh-plugin-ptc-quickjs monitorRuntime consumer')
      })
    }
    yield ctx.on('session/event', (session, event) => {
      if (session?.id === undefined) return
      const sessionId = String(session.id)
      const reason = viewInvalidationReason(event)
      if (reason === 'turn-start') {
        pendingViewRefresh.delete(sessionId)
        invalidateSession(sessionId, reason)
        return
      }
      if (reason === 'tool-activation') {
        // Mark the activation for the next step boundary: an in-flight step keeps
        // its captured ToolStep declarations (including parallel calls), and the
        // next pre-step rebuilds run_code signatures with the activated tools.
        pendingViewRefresh.add(sessionId)
        writeProbe(cfg.probeFile, { event: 'view-refresh-pending', sessionId, reason })
        return
      }
      if (event?.type === 'step/end' && pendingViewRefresh.has(sessionId)) {
        pendingViewRefresh.delete(sessionId)
        invalidateSession(sessionId, 'tool-activation')
      }
    })
    yield ctx.on('session/disposed', (session) => {
      if (session?.id === undefined) return
      const sessionId = String(session.id)
      pendingViewRefresh.delete(sessionId)
      invalidateSession(sessionId, 'session-disposed')
      void backgroundManager.cancelForSession(sessionId, 'session disposed').catch((error) => {
        writeProbe(cfg.probeFile, {
          event: 'background-session-cancel-error',
          sessionId,
          reason: errorMessage(error),
        })
      })
      for (const active of [...activeRuns]) {
        if (active.sessionId === sessionId) {
          active.cancelReason = active.cancelReason ?? 'session disposed'
          active.controller.abort(new Error('session disposed'))
        }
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
              const seq = appendPluginRecord(session, PTC_STORE_RECORD, payload)
              writeProbe(cfg.probeFile, {
                event: 'store-persisted',
                sessionId: session.id === undefined ? null : String(session.id),
                callId: stage.callId,
                recordType: PTC_STORE_RECORD,
                logicalEvent: PTC_STORE_EVENT,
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
      const reason = 'dsh-plugin-ptc-quickjs unloaded'
      const statsBefore = pool.stats
      const backgroundBefore = backgroundManager.stats()
      const activeBefore = activeRuns.size
      const backgroundCleanup = backgroundManager.dispose(reason)
      pool.dispose(reason)
      for (const active of [...activeRuns]) {
        active.cancelReason = active.cancelReason ?? reason
        try {
          active.controller.abort(new Error(reason))
        } catch {
          // Already aborted.
        }
      }
      const viewsBefore = views.size
      views.clear()
      pendingViewRefresh.clear()
      stagedByCallId.clear()
      ownEntries.clear()
      sourceRef.current = undefined
      seamRef.current = undefined
      return (async () => {
        try {
          await backgroundCleanup
        } catch (error) {
          writeProbe(cfg.probeFile, { event: 'background-dispose-error', reason: errorMessage(error) })
        }
        writeProbe(cfg.probeFile, {
          event: 'dispose',
          activeRunsBeforeDispose: activeBefore,
          remainingActiveRuns: activeRuns.size,
          viewsBeforeClear: viewsBefore,
          remainingViews: views.size,
          remainingStaged: stagedByCallId.size,
          backgroundBefore,
          background: backgroundManager.stats(),
          pool: statsBefore,
          poolAfter: pool.stats,
        })
      })()
    }
  }, 'dsh-plugin-ptc-quickjs reversible effects')
}
