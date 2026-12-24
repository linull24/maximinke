/**
 * dsh-plugin-ui - Host half.
 *
 * Full external dsh Web UI companion for the Step 5B Bunny ledger. Pure
 * consumer: registers only a client-visible wire projection derived from
 * existing Bunny records, human slash commands (/space, /library, /tasks) and
 * loopback HTTP routes for Library index/cache info. No model tools, no
 * ctx.tools changes, no tool-view/system-prompt/request changes and no
 * model-visible event writes.
 *
 * Every effect is owned by the calling Cordis fiber: disabling the Loader row
 * withdraws the projection, commands and routes and leaves native dsh Web and
 * persisted ledger data intact.
 */

import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { normalizeUiConfig } from './src/config.js'
import { seedVisibleResult } from './src/seed-visible.js'
import { workspacePathOf } from './src/workspace-view.js'
import {
  UI_PROJECT_ERROR_CODES,
  PROJECT_BUNNY_PRESET,
  ProjectBunnyStore,
  ProjectError,
} from './src/projects.js'
import {
  UI_PROJECTION_KEY,
  createUiProjectionDefinition,
  hasUiContent,
  uiCounts,
  collectQueues,
  libraryRoleCounts,
} from './src/projection.js'
import { LibraryIndexCache, LibraryIndexError, composeLibraryPage } from './src/library.js'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { applyConsentAnswers, listConsents, normalizeConsentRequestInput, onConsentChange, registerConsent, renderPendingConsentNotice } from './src/consent.js'
import { abandonPendingQuestions, applyQuestionAnswers, claimPanelQuestion, isPanelQuestionRequest, listQuestions, onQuestionChange, registerPanelQuestion, removeQuestionByCallId, skippedAnswersFor } from './src/questions.js'
import { bunnyQuestionOf, critiqueQuestions, criticFailureMessage, renderAnswerPayload, renderPendingNotice } from './src/critic.js'
import {
  CLEAR_COMMAND_NAME,
  createBunnyClearRegistrar,
  createClearCommandDefinition,
  isBunnySessionAgent,
} from './src/clear.js'

export const name = 'dsh-plugin-ui'
export const inject = ['sessionProjections']

export const PROJECTION_KEY = UI_PROJECTION_KEY
export const INFO_PATH = '/plugins/dsh-plugin-ui/info'
export const LIBRARY_PATH = '/api/dsh-ui/library'
export const OVERVIEW_PATH = '/api/dsh-ui/overview'
export const RUNTIME_PATH = '/api/dsh-ui/runtime'
export const RUNTIME_STREAM_PATH = '/api/dsh-ui/runtime-stream'
export const TASK_REPLY_PATH = '/api/dsh-ui/task-reply'
export const TASK_STOP_PATH = '/api/dsh-ui/task-stop'
export const PROJECTS_PATH = '/api/dsh-ui/projects'
export const PROJECT_SYNC_PATH = '/api/dsh-ui/projects/sync'
export const PROJECT_ACTION_PATH = '/api/dsh-ui/projects/action'
export const PROJECT_ACTIONS = Object.freeze(['enable', 'disable', 'settings', 'link-item', 'unlink-item'])
export const CONSENT_LIST_PATH = '/api/dsh-ui/decisions'
export const CONSENT_STREAM_PATH = '/api/dsh-ui/decisions/stream'
export const CONSENT_ANSWER_PATH = '/api/dsh-ui/decisions/answer'
export const CONSENT_TOOL_NAME = 'bunny_consent'
export const PROJECT_WORKSPACE_TARGET = 'workspace'
export const UI_COMMANDS = Object.freeze(['space', 'library', 'tasks'])
export const U4_CONSUMED_KEYS = Object.freeze(['ui', 'async'])
export const U4_OPTIONAL_SERVICES = Object.freeze(['asyncRuntime', 'waitRuntime', 'monitorRuntime', 'bunnyCoordinator'])
export const TASK_REPLY_MAX_CHARS = 8000
export const DECORATED_HOST_COMMAND = 'bunny'
export const QUESTION_TOOL_NAMES = Object.freeze(['ask_user_question', 'bunny_ask_user'])

export const Config = z.object({
  enabled: z.boolean().default(true),
  probeFile: z.string().default(''),
  projectStateFile: z.string().default(''),
  libraryDefaultLimit: z.natural().default(50),
  libraryMaxLimit: z.natural().default(200),
  questionCriticMode: z.union(['enforce', 'advisory']).default('enforce'),
})

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Diagnostics must never break activation or the host.
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function writeJson(res, data, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

async function readJsonRequest(request) {
  let raw = ''
  for await (const chunk of request) raw += new TextDecoder().decode(chunk)
  if (raw.length > 64000) throw new TypeError('request body too large')
  if (raw.trim() === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new TypeError('request body must be JSON')
  }
}

function routeError(code, message) {
  return { ok: false, error: { code, message } }
}

function decisionKindOf(item) {
  if (item?.kind === 'question' || item?.kind === 'consent') return item.kind
  return String(item?.id ?? '').startsWith('ask_') ? 'question' : 'consent'
}

function decisionList() {
  const consents = listConsents().map((request) => ({ ...request, kind: 'consent' }))
  const questions = listQuestions().map((entry) => ({ ...entry, kind: 'question' }))
  return [...consents, ...questions].sort((left, right) => Number(left.createdAt ?? 0) - Number(right.createdAt ?? 0) || String(left.id ?? '').localeCompare(String(right.id ?? '')))
}

function panelQuestionWorkspaceOf(ctx, sessionId) {
  try {
    const sessions = serviceOf(ctx, 'sessions')
    const session = sessions !== null && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
    const cwd = session?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return basenameOfPath(cwd)
  } catch {
    // A missing workspace label never blocks the panel question.
  }
  return ''
}

function serviceOf(ctx, key) {
  try {
    const value = ctx.get?.(key) ?? ctx[key]
    return value === undefined ? null : value
  } catch {
    return null
  }
}

function listLiveSessions(ctx) {
  const sessions = serviceOf(ctx, 'sessions')
  return sessions !== null && typeof sessions.list === 'function' ? (sessions.list() ?? []) : []
}

function isRootSession(session) {
  const header = session?.header ?? {}
  if (header.origin === 'subagent') return false
  if (typeof header.delegationDepth === 'number' && header.delegationDepth > 0) return false
  return true
}

function findAssignmentRootSession(ctx, handle, assignmentId, hintSessionId) {
  const hint = typeof hintSessionId === 'string' && hintSessionId !== '' ? hintSessionId : ''
  let first = null
  for (const session of listLiveSessions(ctx)) {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') continue
    if (!isRootSession(session)) continue
    try {
      const state = readState(handle, session)
      const assignment = state?.assignments?.[assignmentId]
      if (assignment === undefined || assignment === null) continue
      if (hint !== '' && sessionId === hint) return { session, sessionId, assignment }
      if (first === null) first = { session, sessionId, assignment }
    } catch {
      // Sessions without a projection state are not ledger roots.
    }
  }
  return first
}

async function runtimeSnapshot(ctx, hintSessionId) {
  const capabilities = {
    async: serviceOf(ctx, 'asyncRuntime') !== null,
    wait: serviceOf(ctx, 'waitRuntime') !== null,
    monitors: serviceOf(ctx, 'monitorRuntime') !== null,
    coordinator: serviceOf(ctx, 'bunnyCoordinator') !== null,
    jobs: serviceOf(ctx, 'jobs') !== null,
  }
  let monitors = []
  const monitorService = serviceOf(ctx, 'monitorRuntime')
  if (monitorService !== null && typeof monitorService.list === 'function') {
    try {
      monitors = monitorService.list().map((monitor) => ({
        monitorId: String(monitor.monitorId ?? monitor.jobId ?? ''),
        jobId: String(monitor.jobId ?? monitor.monitorId ?? ''),
        ownerSessionId: String(monitor.ownerSessionId ?? ''),
        sourceType: String(monitor.sourceType ?? ''),
        label: String(monitor.label ?? ''),
        status: String(monitor.status ?? 'running'),
        ttlMs: Number(monitor.ttlMs ?? 0),
        startedAt: Number(monitor.startedAt ?? 0),
        expiresAt: Number(monitor.expiresAt ?? 0),
        lineCount: Number(monitor.lineCount ?? 0),
      }))
    } catch {
      monitors = []
    }
  }
  let waits = []
  let recentWaits = []
  const waitService = serviceOf(ctx, 'waitRuntime')
  if (waitService !== null && typeof waitService.snapshot === 'function') {
    try {
      const snapshot = waitService.snapshot()
      waits = Array.isArray(snapshot?.active) ? snapshot.active : []
      recentWaits = Array.isArray(snapshot?.recent) ? snapshot.recent : []
    } catch {
      waits = []
      recentWaits = []
    }
  }
  return {
    ok: true,
    plugin: name,
    capabilities,
    waits,
    recentWaits,
    monitors,
    nativeJobs: 'ui-jobs',
    consumerOnly: true,
    noPolling: true,
  }
}

function defaultProjectStateFile() {
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = envHome !== '' ? envHome : join(homedir(), '.dsh')
  return join(home, 'ui', 'project-bunny.json')
}

function projectErrorStatus(code) {
  if (code === UI_PROJECT_ERROR_CODES.WORKSPACE_NOT_FOUND || code === UI_PROJECT_ERROR_CODES.PROJECT_NOT_FOUND) return 404
  if (code === UI_PROJECT_ERROR_CODES.SETTING_FORBIDDEN || code === UI_PROJECT_ERROR_CODES.INVALID) return 400
  if (code === UI_PROJECT_ERROR_CODES.CAPABILITY) return 503
  if (code === UI_PROJECT_ERROR_CODES.PRESET_MISSING
    || code === UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED
    || code === UI_PROJECT_ERROR_CODES.PIN_FAILED) return 409
  return 500
}

function readJsonBody(request, maxBytes = 131072) {
  return new Promise((resolvePromise, reject) => {
    if (request.method === 'GET' || request.method === 'HEAD') {
      resolvePromise({})
      return
    }
    const chunks = []
    let size = 0
    let settled = false
    function fail(message) {
      if (settled) return
      settled = true
      reject(new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, message))
    }
    request.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        fail('request body exceeds ' + maxBytes + ' bytes')
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolvePromise({})
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'request body must be a JSON object'))
          return
        }
        resolvePromise(parsed)
      } catch (error) {
        reject(new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'invalid JSON body: ' + errorText(error)))
      }
    })
    request.on('error', (error) => fail('request body failed: ' + errorText(error)))
  })
}

function createHostProjectAdapter(ctx) {
  const services = { workspaceRegistry: null, sessionController: null, agentPresets: null, sessions: null, sessionQuery: null, agents: null }
  function resolveService(name) {
    let service = services[name]
    if (service !== null && service !== undefined) return service
    try {
      service = ctx.get?.(name) ?? ctx[name]
    } catch {
      service = undefined
    }
    if (service !== undefined && service !== null) services[name] = service
    return service
  }
  function requireRegistry() {
    const registry = resolveService('workspaceRegistry')
    if (registry === undefined || registry === null) {
      throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'dsh 工作区服务（workspaceRegistry）不可用，无法维护内置 Bunny')
    }
    return registry
  }
  function requireSessionController() {
    const controller = resolveService('sessionController')
    if (controller === undefined || controller === null) {
      throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'dsh 会话服务（sessionController）不可用，无法创建或恢复内置 Bunny 会话')
    }
    return controller
  }
  function mapWorkspace(workspace, fallbackId = '', registry) {
    const workspaceId = String(workspace?.id ?? workspace?.workspaceId ?? fallbackId)
    let sessionIds = []
    try {
      const raw = workspace?.sessionIds
      if (raw !== undefined && raw !== null) sessionIds = Array.from(raw, (value) => String(value))
    } catch {
      sessionIds = []
    }
    return {
      workspaceId,
      id: workspaceId,
      title: typeof workspace?.title === 'string' ? workspace.title : '',
      path: workspacePathOf(workspace, registry),
      sessionIds,
    }
  }
  return {
    async getWorkspace(workspaceId) {
      const registry = requireRegistry()
      if (typeof registry.get !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.get is unavailable')
      const workspace = registry.get(workspaceId)
      return workspace === undefined || workspace === null ? null : mapWorkspace(workspace, workspaceId, registry)
    },
    async listWorkspaces() {
      const registry = requireRegistry()
      if (typeof registry.list !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.list is unavailable')
      return registry.list().map((workspace) => mapWorkspace(workspace, '', registry))
    },
    async pinnedSessionIds() {
      const registry = requireRegistry()
      const ids = registry.pinnedSessionIds
      return ids === undefined || ids === null ? [] : Array.from(ids, (value) => String(value))
    },
    async archivedSessionIds() {
      const registry = requireRegistry()
      const ids = registry.archivedSessionIds
      return ids === undefined || ids === null ? [] : Array.from(ids, (value) => String(value))
    },
    async assertPreset(preset) {
      const presets = resolveService('agentPresets')
      if (presets === undefined || presets === null || typeof presets.resolve !== 'function') {
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.PRESET_MISSING,
          'Bunny preset is required: mount a @deepseek-ai/dsh-agent-preset row with id "bunny" (see the cordis.patch.yml preset example)',
          { preset },
        )
      }
      try {
        const resolved = await presets.resolve(preset)
        if (resolved !== undefined && resolved !== null && resolved.broken !== undefined) {
          throw new Error('preset activation failed: ' + String(resolved.broken))
        }
        return resolved
      } catch (error) {
        if (error instanceof ProjectError) throw error
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.PRESET_MISSING,
          'Bunny preset "' + preset + '" is unavailable: ' + errorText(error),
          { preset },
        )
      }
    },
    async createSession(request) {
      const controller = requireSessionController()
      if (typeof controller.create !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'sessionController.create is unavailable')
      const payload = {}
      if (typeof request?.workspaceId === 'string' && request.workspaceId !== '') payload.workspaceId = request.workspaceId
      if (typeof request?.cwd === 'string' && request.cwd !== '') payload.cwd = request.cwd
      if (request?.agentPreset !== undefined) payload.agentPreset = request.agentPreset
      const created = await controller.create(payload)
      return {
        sessionId: String(created?.sessionId ?? ''),
        agentPreset: created?.agentPreset === undefined ? null : String(created.agentPreset),
      }
    },
    async archiveSession(sessionId, options = {}) {
      const registry = requireRegistry()
      if (typeof registry.archiveSession !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.archiveSession is unavailable')
      await registry.archiveSession(sessionId, options?.stopActivity === true ? { stopActivity: true } : {})
    },
    async findWorkspaceForSession(sessionId, cwd = '') {
      const registry = requireRegistry()
      if (typeof registry.list !== 'function') return null
      const workspaces = registry.list()
      const wanted = String(sessionId ?? '')
      for (const workspace of workspaces) {
        let sessionIds = []
        try {
          const raw = workspace?.sessionIds
          if (raw !== undefined && raw !== null) sessionIds = Array.from(raw, (value) => String(value))
        } catch {
          sessionIds = []
        }
        if (sessionIds.includes(wanted)) return mapWorkspace(workspace, '', registry)
      }
      if (typeof cwd === 'string' && cwd !== '') {
        if (typeof registry.resolveByPath === 'function') {
          try {
            const byPath = await registry.resolveByPath(cwd)
            if (byPath !== undefined && byPath !== null) return mapWorkspace(byPath, '', registry)
          } catch {
            // An unregistered directory falls back to the exact path scan below.
          }
        }
        const direct = workspaces.find((workspace) => workspacePathOf(workspace, registry) === cwd)
        if (direct !== undefined) return mapWorkspace(direct, '', registry)
      }
      return null
    },
    async renameSession(sessionId, title) {
      const controller = requireSessionController()
      if (typeof controller.rename !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'sessionController.rename is unavailable')
      const accepted = await controller.rename({ sessionId, title })
      return typeof accepted?.title === 'string' ? accepted.title : title
    },
    async pinSession(sessionId) {
      const registry = requireRegistry()
      if (typeof registry.pinSession !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.pinSession is unavailable')
      await registry.pinSession(sessionId)
    },
    async unpinSession(sessionId) {
      const registry = requireRegistry()
      if (typeof registry.unpinSession !== 'function') throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.unpinSession is unavailable')
      await registry.unpinSession(sessionId)
    },
    async seedVisible(sessionId) {
      return seedVisibleResult(sessionId, resolveService('sessions'))
    },
  }
}

async function collectNativeProjectState(ctx) {
  const adapter = createHostProjectAdapter(ctx)
  try {
    const [workspaces, pinnedSessionIds, archivedSessionIds] = await Promise.all([
      adapter.listWorkspaces(),
      adapter.pinnedSessionIds(),
      adapter.archivedSessionIds(),
    ])
    return {
      available: true,
      workspaces,
      pinnedSessionIds,
      archivedSessionIds,
    }
  } catch (error) {
    return {
      available: false,
      workspaces: [],
      pinnedSessionIds: [],
      archivedSessionIds: [],
      error: errorText(error),
    }
  }
}

async function projectRoutePayload(ctx, store, extra = {}) {
  return {
    ok: true,
    plugin: name,
    ...store.snapshot(),
    native: await collectNativeProjectState(ctx),
    ...extra,
  }
}

function readState(handle, session) {
  const state = handle.stateOf(session)
  if (state === undefined) throw new Error('ui projection state is unavailable')
  return state
}

function sessionCwdOf(session) {
  const cwd = session?.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
}

function basenameOfPath(path) {
  if (typeof path !== 'string' || path === '') return ''
  const parts = path.replace(/[/\\]+$/, '').split(/[/\\]/)
  return parts[parts.length - 1] ?? ''
}

function hostSourcesFromLive(ctx, handle) {
  const sessions = ctx.get?.('sessions') ?? ctx.sessions
  const list = typeof sessions?.list === 'function' ? sessions.list() : []
  const sources = []
  const warnings = []
  const seen = new Set()
  for (const session of list ?? []) {
    const sessionId = String(session?.id ?? '')
    if (sessionId === '') continue
    seen.add(sessionId)
    try {
      const state = readState(handle, session)
      if (!hasUiContent(state)) continue
      const cwd = sessionCwdOf(session)
      sources.push({
        sessionId,
        cwd,
        label: basenameOfPath(cwd) || sessionId,
        state,
      })
    } catch (error) {
      warnings.push({ sessionId, message: errorText(error) })
    }
  }
  return { sources, warnings, seen }
}

/**
 * Collect every session's ui state (live sessions first, cold sessions
 * through the optional sessionQuery observation seam) for Host index routes.
 */
async function collectHostSources(ctx, handle) {
  const live = hostSourcesFromLive(ctx, handle)
  const sources = live.sources
  const errors = []
  const warnings = [...live.warnings]
  const seen = live.seen
  const query = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (query !== undefined && query !== null && typeof query.listSessions === 'function' && typeof query.observeSession === 'function') {
    let records = []
    try {
      records = await query.listSessions()
    } catch (error) {
      errors.push({ sessionId: '*', message: 'session listing failed: ' + errorText(error) })
    }
    for (const record of records ?? []) {
      const header = record?.header
      const sessionId = String(header?.id ?? record?.id ?? '')
      if (sessionId === '' || seen.has(sessionId)) continue
      // Task/helper subagent child logs are not ledger roots; avoid cold-reading them.
      if (header?.origin === 'subagent') continue
      // ui folds plugin:bunny/* events (plus legacy plugin:mcode/bunny-* reads),
      // which are written by Bunny-preset sessions. Skip other presets on cold
      // reads so the index does not decompress every unrelated stored session.
      const preset = header?.agentPreset
      if (typeof preset === 'string' && preset !== 'bunny') continue
      seen.add(sessionId)
      let observation
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'all' })
        const value = observation?.projections?.values?.[PROJECTION_KEY]
        if (value !== undefined && hasUiContent(value)) {
          const cwd = typeof observation?.header?.cwd === 'string' ? observation.header.cwd : (typeof header?.cwd === 'string' ? header.cwd : '')
          sources.push({
            sessionId,
            cwd,
            label: basenameOfPath(cwd) || sessionId,
            state: value,
          })
        }
      } catch (error) {
        // One unreadable cold session must not take down the whole index;
        // keep every other source visible and report the skipped log.
        warnings.push({ sessionId, message: errorText(error) })
      } finally {
        try {
          if (observation && typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
        } catch {
          // Lease disposal is best-effort; the read itself already settled.
        }
      }
    }
  }
  return { sources, errors, warnings }
}

function commandTextFor(domain, state) {
  if (domain === 'space') {
    return JSON.stringify({
      spaces: (state.spaceOrder ?? []).map((id) => state.spaces[id]).filter(Boolean),
      items: (state.itemOrder ?? []).map((id) => state.items[id]).filter(Boolean),
    })
  }
  if (domain === 'tasks') {
    const queues = collectQueues(state)
    return JSON.stringify({
      assignments: (state.assignmentOrder ?? []).map((id) => state.assignments[id]).filter(Boolean),
      waiting: queues.waiting.map((assignment) => assignment.assignmentId),
      needsYou: queues.needsYou.map((assignment) => assignment.assignmentId),
      pendingAsks: queues.pendingAsks.map((ask) => ({ askId: ask.askId, assignmentId: ask.assignmentId, question: ask.question })),
    })
  }
  return JSON.stringify({
    entries: (state.libraryOrder ?? []).map((id) => state.library[id]).filter(Boolean),
    counts: libraryRoleCounts(state),
  })
}

function parseNonNegativeIntParam(query, key) {
  if (!query.has(key)) return undefined
  const raw = query.get(key)
  if (raw === null || !/^\d+$/.test(raw)) throw new TypeError(key + ' must be a non-negative integer')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(key + ' must be a non-negative integer')
  return value
}

function parsePositiveIntParam(query, key) {
  if (!query.has(key)) return undefined
  const raw = query.get(key)
  if (raw === null || !/^\d+$/.test(raw)) throw new TypeError(key + ' must be a positive integer')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(key + ' must be a positive integer')
  return value
}

async function resolveLiveAgent(ctx, sessionId) {
  let agent = null
  try {
    const agents = serviceOf(ctx, 'agents')
    if (agents !== null && typeof agents.get === 'function') {
      const found = agents.get(sessionId)
      if (found !== undefined && found !== null) agent = found.agent ?? found
    }
  } catch { /* fall through to resume */ }
  if (agent === null) {
    try {
      const controller = serviceOf(ctx, 'sessionController')
      if (controller !== null && typeof controller.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(sessionId)
        if (resolved !== null && resolved !== undefined) {
          if (resolved.agent !== undefined && resolved.agent !== null) agent = resolved.agent
          else if (resolved.session !== undefined) agent = resolved
        }
      }
    } catch { /* unresolved sessions report delivery failure below */ }
  }
  return agent
}

function isQuestionToolName(name) {
  return name === 'ask_user_question' || name === 'bunny_ask_user'
}

function questionInputOfToolCall(name, args) {
  const input = args !== null && typeof args === 'object' ? args : {}
  if (name === 'bunny_ask_user') return [bunnyQuestionOf(input)]
  return input.questions
}

async function deliverQuestionAnswer(ctx, entry, payload) {
  const agent = await resolveLiveAgent(ctx, entry.sessionId)
  if (agent === null || (typeof agent.steer !== 'function' && typeof agent.followup !== 'function')) return false
  const answers = payload.answers
  if (entry.delivery === 'native' && entry.tool === 'ask_user_question' && entry.callId !== '') {
    const userQuestions = serviceOf(ctx, 'userQuestions')
    if (userQuestions !== null && typeof userQuestions.answer === 'function') {
      try {
        if (userQuestions.answer(agent, entry.callId, { answers }) === true) return true
      } catch (error) {
        if (error !== null && typeof error === 'object' && error.code === 'REPLY_QUEUED') return true
      }
    }
    const fallback = createUserMessage({
      content: [{ type: 'text', text: renderAnswerPayload(entry, answers) }],
      source: { kind: 'user-question-reply', callId: entry.callId, outcome: 'answered' },
    })
    try {
      if (typeof agent.steer === 'function') { agent.steer(fallback); return true }
    } catch { /* idle agents admit steering as followup */ }
    try {
      if (typeof agent.followup === 'function') { agent.followup(fallback); return true }
    } catch { /* delivery failure reported to the panel below */ }
    return false
  }
  const message = createUserMessage({
    content: [{ type: 'text', text: renderAnswerPayload(entry, answers) }],
    source: { kind: 'user' },
  })
  try {
    if (typeof agent.steer === 'function') { agent.steer(message); return true }
  } catch { /* idle agents admit steering as followup */ }
  try {
    if (typeof agent.followup === 'function') { agent.followup(message); return true }
  } catch {
    return false
  }
  return false
}

async function deliverConsentMessage(ctx, sessionId, text) {
  const agent = await resolveLiveAgent(ctx, sessionId)
  if (agent === null || (typeof agent.steer !== 'function' && typeof agent.followup !== 'function')) return false
  const message = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  try {
    if (typeof agent.steer === 'function') { agent.steer(message); return true }
  } catch { /* idle or non-steerable agent admits the same message as a followup */ }
  try {
    if (typeof agent.followup === 'function') { agent.followup(message); return true }
  } catch (error) {
    return false
  }
  return false
}

/**
 * Mount the UI Host half: wire projection, human commands and loopback routes.
 */
export async function apply(ctx, config = {}) {
  const cfg = normalizeUiConfig(config)
  const stateFile = cfg.projectStateFile !== '' ? cfg.projectStateFile : defaultProjectStateFile()
  const probeProject = (record) => writeProbe(cfg.probeFile, record)
  if (!cfg.enabled) {
    let disposed = false
    let cleanup = null
    try {
      const disabledStore = new ProjectBunnyStore({ path: stateFile, adapter: createHostProjectAdapter(ctx), probe: probeProject })
      disabledStore.load()
      cleanup = await disabledStore.cleanupOnUninstall()
    } catch (error) {
      writeProbe(cfg.probeFile, { event: 'project-uninstall-cleanup-error', reason: errorText(error) })
    }
    const cleanupSummary = cleanup === null
      ? null
      : { cleaned: cleanup.cleanedSessionIds.length, dataPreserved: cleanup.dataPreserved, projectsCount: cleanup.projectsCount, retiredCount: cleanup.retiredCount }
    writeProbe(cfg.probeFile, { event: 'apply', enabled: false, key: PROJECTION_KEY, projectCleanup: cleanupSummary })
    ctx.effect(() => () => {
      if (disposed) return
      disposed = true
      writeProbe(cfg.probeFile, { event: 'dispose', enabled: false, projectionWithdrawn: true, commandsWithdrawn: true, routesWithdrawn: true, dataPreserved: true, projectCleanup: cleanupSummary })
    }, 'dsh-plugin-ui disabled probe')
    return null
  }

  const questionToolDefinition = defineTool({
    name: 'ask_user_question',
    host: 'independent',
    description: [
      'Ask the user ONE key decision that you cannot decide yourself, and return immediately without waiting.',
      'The question enters the maximinke 代办 panel. While waiting for the answer, continue parallel work that does not depend on it; if your next step depends on the answer, end this turn instead of waiting in place or asking again. The answer arrives later as a user message. Never treat this pending result as an answer or as permission to act.',
      'Use plain user-facing language in the user language. Never ask a meta-question such as "下一步做什么" or "what should I do next", and never push your own next-step decision back to the user: analyze first, state your own judgment and concrete proposal, then ask only the one key decision that only the user can make.',
      'For a choice, provide 2 to 4 mutually exclusive comparable options and mark the recommended one with recommended: true (do not write "(Recommended)" in the label). Every option must include benefits and drawbacks; effort and fit are shown in the fixed comparison table 方案 / 收益 / 缺点 / 工作量 / 目标契合程度. The user can also type a custom answer, so never add an Other option. Never ask acceptance questions like "是否接受" or "should I proceed".',
      'A call contains exactly one question. For open-ended missing information, offer likely options and let the user type a custom answer.',
    ].join(' '),
    parameters: {
      questions: {
        type: 'array',
        required: true,
        description: 'Exactly one key decision question to queue in the 代办 panel.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Stable id echoed in the answer.' },
            question: { type: 'string', required: true, description: 'One concrete, directly answerable decision in plain user-facing language, with the context and consequences needed to decide.' },
            header: { type: 'string', description: 'Optional short plain-text heading.' },
            detail: { type: 'string', description: 'Optional supporting context.' },
            multi_select: { type: 'boolean', description: 'Whether more than one option may be selected.' },
            options: {
              type: 'array',
              description: '2 to 4 comparable options; the user can also type a custom answer.',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  label: { type: 'string', required: true, description: 'Short self-contained choice in the user language; no (Recommended) marker.' },
                  description: { type: 'string', description: 'Optional one-line tradeoff or impact.' },
                  benefits: { type: 'string', required: true, description: 'What this option buys (收益).' },
                  drawbacks: { type: 'string', required: true, description: 'What this option costs or risks (缺点).' },
                  effort: { type: 'string', description: 'Expected workload (工作量).' },
                  fit: { type: 'string', description: 'How well it fits the goal (目标契合程度).' },
                  recommended: { type: 'boolean', description: 'Mark at most one recommended option; it is your suggestion, not the user answer.' },
                },
              },
            },
          },
        },
      },
      timeout: { type: 'integer', description: 'Compatibility field only. Questions always return immediately here and never wait.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pending: { type: 'boolean', enum: [true], required: true, description: 'Always true: the question waits in the 代办 panel.' },
          callId: { type: 'string', required: true, description: 'Tool call identity for the later answer message.' },
          id: { type: 'string', required: true, description: 'Panel entry identity.' },
          message: { type: 'string', required: true, description: 'How to continue while waiting for the answer.' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: async (args, exec) => {
      const agent = exec?.agent
      if (agent === undefined || agent === null) throw new Error('ask_user_question requires a live agent')
      const session = agent.session
      if (session?.header?.origin === 'subagent') {
        throw new Error('human interaction is unavailable while the calling agent is owned by another live agent; include the unresolved question or decision in the child agent final result')
      }
      const report = critiqueQuestions(args?.questions, { mode: cfg.questionCriticMode })
      if (!report.ready) throw new Error(criticFailureMessage(report))
      const sessionId = String(agent.id ?? session?.id ?? '')
      if (sessionId === '') throw new Error('ask_user_question requires a live session')
      const callId = String(exec.callId ?? '')
      const entry = registerPanelQuestion({
        sessionId,
        workspace: panelQuestionWorkspaceOf(ctx, sessionId),
        callId,
        tool: 'ask_user_question',
        delivery: 'native',
        questions: report.questions,
      })
      writeProbe(cfg.probeFile, { event: 'question-queued', tool: 'ask_user_question', callId, questionId: entry.id, sessionId })
      return { pending: true, callId, id: entry.id, message: renderPendingNotice(entry, report.warnings) }
    },
  })

  const questionPanelService = {
    async enqueue(input) {
      const agent = input?.agent
      if (agent === undefined || agent === null) throw new Error('bunny_ask_user requires a live agent')
      const sessionId = String(agent.id ?? agent.session?.id ?? '')
      if (sessionId === '') throw new Error('bunny_ask_user requires a live session')
      const rawQuestions = Array.isArray(input.questions) ? input.questions : [bunnyQuestionOf(input.args ?? {})]
      const report = critiqueQuestions(rawQuestions, { mode: cfg.questionCriticMode, legacyOptions: true })
      if (!report.ready) throw new Error(criticFailureMessage(report))
      const callId = String(input.callId ?? '')
      const entry = registerPanelQuestion({
        sessionId,
        workspace: panelQuestionWorkspaceOf(ctx, sessionId),
        callId,
        tool: 'bunny_ask_user',
        delivery: 'direct',
        questions: report.questions,
      })
      writeProbe(cfg.probeFile, { event: 'question-queued', tool: 'bunny_ask_user', callId, questionId: entry.id, sessionId })
      return { pending: true, id: entry.id, callId, message: renderPendingNotice(entry, report.warnings) }
    },
  }

  const projectionHandle = await ctx.sessionProjections.register(createUiProjectionDefinition())
  const cache = new LibraryIndexCache({ defaultLimit: cfg.libraryDefaultLimit, maxLimit: cfg.libraryMaxLimit })
  const projectStore = new ProjectBunnyStore({
    path: stateFile,
    adapter: createHostProjectAdapter(ctx),
    probe: probeProject,
  })
  projectStore.load()
  ctx.inject(['workspaceRegistry', 'sessionController', 'sessions'], () => {
    void projectStore.reconcile({ reason: 'project-ready' }).catch((error) => {
      writeProbe(cfg.probeFile, { event: 'project-ready-sync-error', reason: errorText(error) })
    })
  })

  // Bunny-only /clear: each live Bunny root Agent receives an exact
  // agent-scoped command registration through its own commands-injected child
  // context. Ordinary and subagent sessions never see or execute it.
  const clearDefinition = createClearCommandDefinition({
    isBunny: (agent) => isBunnySessionAgent(ctx, agent),
    clearSession: (agent, sessionId) => projectStore.clearSession(sessionId, {
      cwd: typeof agent?.session?.header?.cwd === 'string' ? agent.session.header.cwd : '',
    }),
  })
  ctx.inject(['agents'], (scope) => {
    const agents = scope.get?.('agents') ?? scope.agents
    if (agents === undefined || agents === null || typeof agents.list !== 'function') return
    const registrar = createBunnyClearRegistrar({
      ctx,
      agents,
      definition: clearDefinition,
      probe: (record) => writeProbe(cfg.probeFile, record),
    })
    ctx.effect(() => async () => {
      const before = registrar.count()
      await registrar.dispose()
      writeProbe(cfg.probeFile, { event: 'clear-commands-withdrawn', command: CLEAR_COMMAND_NAME, countBefore: before, countAfter: registrar.count() })
    }, 'dsh-plugin-ui: /clear commands')
    writeProbe(cfg.probeFile, { event: 'clear-commands-ready', command: CLEAR_COMMAND_NAME, count: registrar.count() })
  })
  let libraryRequests = 0
  let overviewRequests = 0
  let projectRequests = 0
  let projectActions = 0
  let projectSyncs = 0
  writeProbe(cfg.probeFile, {
    event: 'apply',
    key: PROJECTION_KEY,
    u4: true,
    consumedKeys: [...U4_CONSUMED_KEYS],
    optionalServices: [...U4_OPTIONAL_SERVICES],
    consentRoutes: [CONSENT_LIST_PATH, CONSENT_STREAM_PATH, CONSENT_ANSWER_PATH],
    consentTool: CONSENT_TOOL_NAME,
    questionTools: [...QUESTION_TOOL_NAMES],
    questionCriticMode: cfg.questionCriticMode,
    questionAsyncReturn: true,
    commands: [...UI_COMMANDS],
    decorated: DECORATED_HOST_COMMAND,
    libraryDefaultLimit: cfg.libraryDefaultLimit,
    libraryMaxLimit: cfg.libraryMaxLimit,
    projectRoutes: [PROJECTS_PATH, PROJECT_SYNC_PATH, PROJECT_ACTION_PATH],
    projectPreset: PROJECT_BUNNY_PRESET,
    projectPersistence: stateFile !== '',
  })

  // Pre-submission critic gate on dsh's official tools/pre-execute waterfall. A
  // rejected question returns a model-visible denial with actionable rewrite
  // instructions and never enters the panel (no silent drop or log-only path).
  ctx.effect(function* () {
    if (typeof ctx.on === 'function') {
      yield ctx.on('tools/pre-execute', (exec, next) => {
        if (!isQuestionToolName(exec?.name)) return next()
        let report
        try {
          report = critiqueQuestions(questionInputOfToolCall(exec.name, exec.arguments), {
            mode: cfg.questionCriticMode,
            legacyOptions: exec.name === 'bunny_ask_user',
          })
        } catch (error) {
          return Promise.resolve({ kind: 'deny', reason: '提问评审失败：' + errorText(error), info: { name: 'QuestionCriticError', code: 'QUESTION_CRITIC_ERROR' } })
        }
        if (!report.ready) {
          writeProbe(cfg.probeFile, { event: 'question-critic-rejected', tool: exec.name, callId: String(exec.callId ?? ''), issues: report.issues.map((issue) => ({ path: issue.path, code: issue.code, hard: issue.hard })) })
          return Promise.resolve({ kind: 'deny', reason: criticFailureMessage(report), info: { name: 'QuestionCriticError', code: 'QUESTION_CRITIC_REJECTED' } })
        }
        return next()
      }, { prepend: true })
    }
  }, 'dsh-plugin-ui: question critic hook')

  // Existing user-questions/request interception stays as a compatibility gate
  // for generic waterfall callers: critic failures reject with the same
  // actionable error instead of forwarding to the native popup.
  ctx.effect(function* () {
    if (typeof ctx.on === 'function') {
      yield ctx.on('user-questions/request', (request, next) => {
        if (!isPanelQuestionRequest(request)) return next()
        let report
        try {
          report = critiqueQuestions(request.questions, { mode: cfg.questionCriticMode })
        } catch (error) {
          writeProbe(cfg.probeFile, { event: 'panel-question-claim-error', reason: errorText(error) })
          return Promise.reject(error)
        }
        if (!report.ready) {
          writeProbe(cfg.probeFile, { event: 'question-critic-rejected', tool: 'user-questions/request', issues: report.issues.map((issue) => ({ path: issue.path, code: issue.code, hard: issue.hard })) })
          return Promise.reject(new Error(criticFailureMessage(report)))
        }
        const agent = request?.agent
        const sessionId = String(agent?.id ?? agent?.session?.id ?? '')
        if (sessionId === '') return next()
        try {
          const workspace = panelQuestionWorkspaceOf(ctx, sessionId)
          const claimed = claimPanelQuestion({ ...request, questions: report.questions }, sessionId, workspace)
          writeProbe(cfg.probeFile, { event: 'panel-question-claimed', questionRequestId: claimed.id, sessionId })
          return claimed.promise
        } catch (error) {
          writeProbe(cfg.probeFile, { event: 'panel-question-claim-error', reason: errorText(error) })
          return next()
        }
      }, { prepend: true })
      // The native dsh projection settles a continued question when any answer
      // path closes it (for example the stock Web card); drop the panel entry
      // too so the 代办 list never shows an already answered question.
      yield ctx.on('session/event', (session, event) => {
        if (event?.type !== 'user/message') return
        const source = event.data?.source
        if (source?.kind === 'user-question-reply') removeQuestionByCallId(source.callId)
      }, { global: true })
    }
    yield () => {
      const abandoned = abandonPendingQuestions()
      for (const entry of abandoned.entries) {
        void deliverQuestionAnswer(ctx, entry, { answers: skippedAnswersFor(entry), closed: true }).catch(() => {})
      }
    }
  }, 'dsh-plugin-ui: panel questions')

  ctx.effect(function* () {
    if (typeof ctx.provide === 'function') {
      yield ctx.provide('questionPanel', questionPanelService)
    }
  }, 'dsh-plugin-ui: question panel service')

  ctx.inject(['tools', 'agents'], (scope) => {
    const agents = scope.get?.('agents') ?? scope.agents
    if (agents === undefined || agents === null || typeof agents.list !== 'function') return
    const disposerKey = Symbol.for('maximinke.ui.questionToolDisposers')
    const previous = globalThis[disposerKey] ?? []
    globalThis[disposerKey] = []
    for (const dispose of previous.splice(0)) {
      try { dispose() } catch { /* an earlier scope is already gone */ }
    }
    const own = []
    const registerScoped = (agent) => {
      const tools = agent?.ctx?.tools
      if (tools === undefined || tools === null || typeof tools.register !== 'function') return
      try {
        // The agent scope is nearer than the preset scope, so this registration
        // shadows the preset's ask_user_question without touching the native
        // preset registry. If it cannot register, report it and leave the
        // preset definition intact instead of deleting registry entries.
        const dispose = tools.register(questionToolDefinition)
        if (typeof dispose === 'function') own.push(dispose)
      } catch (error) {
        writeProbe(cfg.probeFile, { event: 'question-tool-register-error', sessionId: String(agent?.id ?? ''), error: errorText(error) })
      }
    }
    for (const agent of agents.list()) registerScoped(agent)
    const emitter = typeof scope.on === 'function' ? scope : ctx
    const offCreated = typeof emitter.on === 'function'
      ? emitter.on('agent/created', (payload) => { if (payload?.agent !== undefined) registerScoped(payload.agent) })
      : undefined
    ctx.effect(() => () => {
      if (typeof offCreated === 'function') { try { offCreated() } catch { /* ignore */ } }
      for (const dispose of own.splice(0).reverse()) {
        try { dispose() } catch { /* ignore */ }
      }
      globalThis[disposerKey] = []
    }, 'dsh-plugin-ui: async ask tool')
    writeProbe(cfg.probeFile, { event: 'question-tool-registered', agents: agents.list().length })
  })

  ctx.effect(() => async () => {
    let cleanup = null
    let cleanupError = null
    try {
      cleanup = await projectStore.cleanupOnUninstall()
    } catch (error) {
      cleanupError = errorText(error)
      writeProbe(cfg.probeFile, { event: 'project-uninstall-cleanup-error', reason: cleanupError })
    }
    const cleanupSummary = cleanup === null
      ? null
      : { cleaned: cleanup.cleanedSessionIds.length, dataPreserved: cleanup.dataPreserved, projectsCount: cleanup.projectsCount, retiredCount: cleanup.retiredCount }
    writeProbe(cfg.probeFile, {
      event: 'dispose',
      key: PROJECTION_KEY,
      u4: true,
      projectionWithdrawn: true,
      commandsWithdrawn: true,
      routesWithdrawn: true,
      dataPreserved: true,
      libraryRequests,
      overviewRequests,
      projectRequests,
      projectActions,
      projectSyncs,
      projectCleanup: cleanupSummary,
      ...(cleanupError === null ? {} : { projectCleanupError: cleanupError }),
      cache: cache.stats(),
    })
  }, 'dsh-plugin-ui probe')

  ctx.inject(['commands'], (scope) => {
    const commands = scope.get?.('commands') ?? scope.commands
    if (commands === undefined || commands === null || typeof commands.register !== 'function') return
    for (const commandName of UI_COMMANDS) {
      const description = commandName === 'space'
        ? '选择工作区或事项'
        : commandName === 'library'
          ? '选择交付物或证据'
          : '选择任务'
      ctx.effect(() => commands.register({
        name: commandName,
        description,
        handler: (invocation) => {
          try {
            const session = invocation?.agent?.session
            if (session === undefined || session === null) return { kind: 'error', text: 'dsh-ui: no session in invocation' }
            const state = readState(projectionHandle, session)
            return { kind: 'success', text: commandTextFor(commandName, state) }
          } catch (error) {
            return { kind: 'error', text: 'dsh-ui: ' + errorText(error) }
          }
        },
      }), 'dsh-plugin-ui: /' + commandName)
    }
  })

  ctx.inject(['tools'], (scope) => {
    const tools = scope.get?.('tools') ?? scope.tools
    if (tools === undefined || tools === null || typeof tools.register !== 'function') return
    try {
      const definition = defineTool({
        name: CONSENT_TOOL_NAME,
        host: 'independent',
        description: 'Register a consent request and return immediately. Provide the exact action, target, and consequences. Only an explicit confirm for this current request authorizes that single action; deny, close, and unanswered requests never authorize; always_allow and high_autonomy are ignored. The user\'s decision returns to this session as a user message.',
        parameters: {
          action: { type: 'string', required: true, description: 'The exact action that needs consent.' },
          target: { type: 'string', required: true, description: 'The exact object or target of the action.' },
          consequences: { type: 'string', required: true, description: 'Concrete consequences shown to the user.' },
          reason: { type: 'string', description: 'Optional reason for this request.' },
          always_allow: { type: 'boolean', description: 'Ignored; never waives consent.' },
          high_autonomy: { type: 'boolean', description: 'Ignored; never waives consent.' },
        },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        execute: async (args, exec) => {
          try {
            const session = exec?.agent?.session
            const sessionId = String(session?.id ?? exec?.agent?.id ?? '')
            if (sessionId === '') throw new Error('consent request requires a live session')
            if (session?.header?.origin === 'subagent') {
              throw new Error('task sub-sessions cannot request user consent; route it through the root session')
            }
            const input = normalizeConsentRequestInput(args ?? {})
            const request = registerConsent(input, sessionId, '')
            return { text: JSON.stringify({ pending: true, consentId: request.id, message: renderPendingConsentNotice(request) }) }
          } catch (error) {
            return { text: JSON.stringify({ pending: false, error: errorText(error) }) }
          }
        },
      })
      ctx.effect(() => tools.register(definition), 'dsh-plugin-ui: consent tool')
    } catch (error) {
      writeProbe(cfg.probeFile, { event: 'consent-tool-register-error', reason: errorText(error) })
    }
  })

  ctx.inject(['webServer'], (scope) => {
    const server = scope.get?.('webServer') ?? scope.webServer
    if (server === undefined || server === null || typeof server.register !== 'function') return

    ctx.effect(() => server.register({
      kind: 'exact',
      path: INFO_PATH,
      resource: async () => jsonResponse({
        ok: true,
        plugin: name,
        key: PROJECTION_KEY,
        u4: {
          consumedKeys: [...U4_CONSUMED_KEYS],
          optionalServices: [...U4_OPTIONAL_SERVICES],
          nativeJobs: 'ui-jobs',
          consumerOnly: true,
          noPolling: true,
          taskReplyMaxChars: TASK_REPLY_MAX_CHARS,
          routes: [RUNTIME_PATH, RUNTIME_STREAM_PATH, TASK_REPLY_PATH, TASK_STOP_PATH],
        },
        consent: {
          tool: CONSENT_TOOL_NAME,
          routes: [CONSENT_LIST_PATH, CONSENT_STREAM_PATH, CONSENT_ANSWER_PATH],
          singleUseCurrentConfirm: true,
          nativeApprovalAndPlanReviewOwnedByDsh: true,
        },
        questions: {
          tools: [...QUESTION_TOOL_NAMES],
          routes: [CONSENT_LIST_PATH, CONSENT_STREAM_PATH, CONSENT_ANSWER_PATH],
          nativeApprovalAndPlanReviewOwnedByDsh: true,
          nativePopupSuppressedForPanelQuestions: true,
          asyncImmediateReturn: true,
          criticMode: cfg.questionCriticMode,
          criticHook: 'tools/pre-execute',
          lateReply: 'userQuestions.answer + user-question-reply steer',
        },
        commands: [...UI_COMMANDS],
        decorated: DECORATED_HOST_COMMAND,
        library: { defaultLimit: cfg.libraryDefaultLimit, maxLimit: cfg.libraryMaxLimit, ...cache.stats() },
        projectBunny: {
          preset: PROJECT_BUNNY_PRESET,
          target: PROJECT_WORKSPACE_TARGET,
          actions: [...PROJECT_ACTIONS],
          routes: [PROJECTS_PATH, PROJECT_SYNC_PATH, PROJECT_ACTION_PATH],
          builtIn: true,
          persistence: stateFile !== '',
        },
        routes: [INFO_PATH, LIBRARY_PATH, OVERVIEW_PATH, RUNTIME_PATH, RUNTIME_STREAM_PATH, TASK_REPLY_PATH, TASK_STOP_PATH, PROJECTS_PATH, PROJECT_SYNC_PATH, PROJECT_ACTION_PATH, CONSENT_LIST_PATH, CONSENT_STREAM_PATH, CONSENT_ANSWER_PATH],
      }),
    }), 'dsh-plugin-ui: info route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: CONSENT_LIST_PATH,
      resource: async () => jsonResponse({ ok: true, plugin: name, decisions: decisionList() }),
    }), 'dsh-plugin-ui: consent list route')

    const consentStreamClients = new Set()
    let consentUnsubscribe = null
    let questionUnsubscribe = null
    const pushConsentSnapshot = () => {
      const payload = 'event: decisions\ndata: ' + JSON.stringify({ ok: true, decisions: decisionList() }) + '\n\n'
      for (const client of [...consentStreamClients]) {
        try { client.write(payload) } catch { consentStreamClients.delete(client) }
      }
    }
    ctx.effect(() => {
      consentUnsubscribe = onConsentChange(pushConsentSnapshot)
      questionUnsubscribe = onQuestionChange(pushConsentSnapshot)
      return () => {
        if (typeof consentUnsubscribe === 'function') consentUnsubscribe()
        consentUnsubscribe = null
        if (typeof questionUnsubscribe === 'function') questionUnsubscribe()
        questionUnsubscribe = null
        for (const client of [...consentStreamClients]) {
          try { client.end() } catch { /* connection already gone */ }
        }
        consentStreamClients.clear()
      }
    }, 'dsh-plugin-ui: consent stream listeners')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: CONSENT_STREAM_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          writeJson(response, routeError('UI_METHOD_NOT_ALLOWED', 'GET only'), 405)
          return
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
        })
        response.write('retry: 0\n\n')
        consentStreamClients.add(response)
        response.on('close', () => { consentStreamClients.delete(response) })
        try {
          response.write('event: decisions\ndata: ' + JSON.stringify({ ok: true, decisions: decisionList() }) + '\n\n')
        } catch { /* initial push failure keeps the stream open for the next change */ }
      },
    }), 'dsh-plugin-ui: consent stream route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: CONSENT_ANSWER_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          writeJson(response, routeError('UI_METHOD_NOT_ALLOWED', 'POST only'), 405)
          return
        }
        let body
        try {
          body = await readJsonBody(request, 131072)
        } catch (error) {
          writeJson(response, routeError('UI_CONSENT_INVALID_BODY', errorText(error)), 400)
          return
        }
        const items = Array.isArray(body?.items) ? body.items : []
        if (items.length === 0) {
          writeJson(response, routeError('UI_CONSENT_INVALID_BODY', 'items is required'), 400)
          return
        }
        try {
          const consentItems = items.filter((item) => decisionKindOf(item) === 'consent')
          const questionItems = items.filter((item) => decisionKindOf(item) === 'question')
          const result = { answered: 0, closed: 0, delivered: 0, skipped: 0, items: [] }
          if (consentItems.length > 0) {
            const consentResult = await applyConsentAnswers(consentItems, async (sessionId, text) => {
              return await deliverConsentMessage(ctx, sessionId, text)
            })
            result.answered += consentResult.answered
            result.delivered += consentResult.delivered
            result.skipped += consentResult.skipped
            result.items.push(...consentResult.items.map((entry) => ({ ...entry, kind: 'consent' })))
          }
          if (questionItems.length > 0) {
            const questionResult = await applyQuestionAnswers(questionItems, (entry, payload) =>
              deliverQuestionAnswer(ctx, entry, payload))
            result.answered += questionResult.answered + questionResult.closed
            result.closed += questionResult.closed
            result.delivered += questionResult.delivered
            result.undelivered = questionResult.undelivered
            result.skipped += questionResult.skipped
            result.items.push(...questionResult.items)
          }
          writeJson(response, { ok: true, plugin: name, ...result }, 200)
        } catch (error) {
          writeJson(response, routeError('UI_CONSENT_ANSWER_FAILED', errorText(error)), 503)
        }
      },
    }), 'dsh-plugin-ui: consent answer route')

    const libraryHandler = async (request, response) => {
      if (request.method !== 'GET') {
        writeJson(response, { ok: false, error: { code: 'UI_METHOD_NOT_ALLOWED', message: 'GET only' } }, 405)
        return
      }
      libraryRequests += 1
      let query
      try {
        query = new URL(request.url, 'http://localhost').searchParams
      } catch {
        writeJson(response, { ok: false, error: { code: 'UI_LIBRARY_INVALID_QUERY', message: 'invalid request URL' } }, 400)
        return
      }
      const roleParam = query.get('role') ?? 'all'
      if (roleParam !== 'all' && roleParam !== 'deliverable' && roleParam !== 'evidence') {
        writeJson(response, { ok: false, error: { code: 'UI_LIBRARY_INVALID_QUERY', message: 'role must be deliverable, evidence, or all' } }, 400)
        return
      }
      let limit
      let cursor
      try {
        limit = parsePositiveIntParam(query, 'limit')
        cursor = parseNonNegativeIntParam(query, 'cursor')
      } catch (error) {
        writeJson(response, { ok: false, error: { code: 'UI_LIBRARY_INVALID_QUERY', message: errorText(error) } }, 400)
        return
      }
      const refresh = query.get('refresh') === '1' || query.get('refresh') === 'true'
      const sourceFilter = query.get('sourceSessionId')
      try {
        const collected = await collectHostSources(ctx, projectionHandle)
        if (collected.errors.length > 0) {
          writeJson(response, {
            ok: false,
            retryable: true,
            error: { code: 'UI_LIBRARY_INDEX_FAILED', message: 'Library index build failed: ' + collected.errors[0].message },
            index: { status: 'failed', errors: collected.errors },
          }, 503)
          return
        }
        let sources = collected.sources
        if (sourceFilter !== null && sourceFilter !== '') {
          sources = sources.filter((source) => source.sessionId === sourceFilter)
          if (sources.length === 0) {
            writeJson(response, {
              ok: false,
              retryable: true,
              error: { code: 'UI_LIBRARY_SOURCE_UNAVAILABLE', message: 'source session ' + sourceFilter + ' has no Bunny ledger yet' },
              index: { status: 'failed', errors: [{ sessionId: sourceFilter, message: 'source unavailable' }] },
            }, 503)
            return
          }
        }
        const built = cache.build(sources, { refresh })
        const payload = composeLibraryPage(built.entries, built, {
          role: roleParam,
          limit,
          cursor,
          defaultLimit: cfg.libraryDefaultLimit,
          maxLimit: cfg.libraryMaxLimit,
        })
        payload.live = {
          total: built.entries.length,
          deliverable: built.entries.filter((entry) => entry.role === 'deliverable').length,
          evidence: built.entries.filter((entry) => entry.role === 'evidence').length,
          sourceCount: built.cache.sourceCount,
        }
        payload.refresh = refresh
        payload.warnings = collected.warnings
        writeJson(response, payload, 200)
      } catch (error) {
        const code = error instanceof LibraryIndexError ? error.code : 'UI_LIBRARY_INDEX_FAILED'
        const details = error instanceof LibraryIndexError && error.details !== undefined ? error.details : undefined
        writeJson(response, {
          ok: false,
          retryable: true,
          error: { code, message: errorText(error), ...(details === undefined ? {} : { details }) },
          index: { status: 'failed', errors: [{ sessionId: '*', message: errorText(error) }] },
        }, code === 'UI_LIBRARY_INDEX_FAILED' ? 503 : 500)
      }
    }
    ctx.effect(() => server.register({
      kind: 'exact',
      path: LIBRARY_PATH,
      handler: libraryHandler,
    }), 'dsh-plugin-ui: library route')

    const streamClients = new Set()
    let streamFlushRunning = false
    let streamFlushAgain = false
    const flushStream = async () => {
      if (streamFlushRunning) {
        streamFlushAgain = true
        return
      }
      streamFlushRunning = true
      try {
        do {
          streamFlushAgain = false
          if (streamClients.size === 0) break
          try {
            const snapshot = await runtimeSnapshot(ctx)
            writeProbe(cfg.probeFile, { event: 'stream-push', clients: streamClients.size, waits: Array.isArray(snapshot.waits) ? snapshot.waits.length : 0, monitors: Array.isArray(snapshot.monitors) ? snapshot.monitors.length : 0 })
            const payload = 'event: runtime\ndata: ' + JSON.stringify(snapshot) + '\n\n'
            for (const client of [...streamClients]) {
              try {
                client.write(payload)
              } catch {
                streamClients.delete(client)
              }
            }
          } catch {
            // Snapshot failures are surfaced by the one-shot route; keep the stream open.
          }
        } while (streamFlushAgain && streamClients.size > 0)
      } finally {
        streamFlushRunning = false
      }
    }
    const scheduleStreamFlush = () => { void flushStream() }
    ctx.effect(function* () {
      if (typeof ctx.on === 'function') {
        yield ctx.on('async/changed', scheduleStreamFlush)
        yield ctx.on('session/event', (_session, event) => {
          const type = String(event?.type ?? '')
          if (type.includes('monitor') || type.includes('wait') || type.includes('ptc-background')) scheduleStreamFlush()
        })
      }
      yield () => {
        for (const client of [...streamClients]) {
          try { client.end() } catch { /* connection already gone */ }
        }
        streamClients.clear()
      }
    }, 'dsh-plugin-ui: runtime stream listeners')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: RUNTIME_STREAM_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          writeJson(response, routeError('UI_METHOD_NOT_ALLOWED', 'GET only'), 405)
          return
        }
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          'connection': 'keep-alive',
        })
        response.write('retry: 0\n\n')
        streamClients.add(response)
        writeProbe(cfg.probeFile, { event: 'stream-connect', clients: streamClients.size })
        response.on('close', () => {
          streamClients.delete(response)
          writeProbe(cfg.probeFile, { event: 'stream-close', clients: streamClients.size })
        })
        try {
          const snapshot = await runtimeSnapshot(ctx)
          if (streamClients.has(response)) {
            response.write('event: runtime\ndata: ' + JSON.stringify(snapshot) + '\n\n')
          }
        } catch {
          // Initial snapshot failure leaves the stream open for the next runtime change.
        }
      },
    }), 'dsh-plugin-ui: runtime stream route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: RUNTIME_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          writeJson(response, routeError('UI_METHOD_NOT_ALLOWED', 'GET only'), 405)
          return
        }
        overviewRequests += 1
        try {
          writeJson(response, await runtimeSnapshot(ctx), 200)
        } catch (error) {
          writeJson(response, routeError('UI_RUNTIME_FAILED', errorText(error)), 503)
        }
      },
    }), 'dsh-plugin-ui: runtime route')

    const taskAction = async (request, response, mode) => {
      const routeName = mode === 'reply' ? 'task-reply' : 'task-stop'
      const capabilityCode = mode === 'reply' ? 'UI_TASK_REPLY_FAILED' : 'UI_TASK_STOP_FAILED'
      if (request.method !== 'POST') {
        writeJson(response, routeError('UI_METHOD_NOT_ALLOWED', 'POST only'), 405)
        return
      }
      let body
      try {
        body = await readJsonRequest(request)
      } catch (error) {
        writeJson(response, routeError('UI_TASK_INVALID_BODY', errorText(error)), 400)
        return
      }
      const assignmentId = typeof body?.assignmentId === 'string' ? body.assignmentId.trim() : ''
      const hintSessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
      if (assignmentId === '') {
        writeJson(response, routeError('UI_TASK_INVALID_BODY', 'assignmentId is required'), 400)
        return
      }
      let message = ''
      let reason = ''
      if (mode === 'reply') {
        message = typeof body?.message === 'string' ? body.message.trim() : ''
        if (message === '') {
          writeJson(response, routeError('UI_TASK_INVALID_BODY', 'message is required'), 400)
          return
        }
        if (message.length > TASK_REPLY_MAX_CHARS) {
          writeJson(response, routeError('UI_TASK_INVALID_BODY', 'message is too long (max ' + TASK_REPLY_MAX_CHARS + ' chars)'), 400)
          return
        }
      } else {
        reason = typeof body?.reason === 'string' && body.reason.trim() !== ''
          ? body.reason.trim().slice(0, 200)
          : '用户从 Bunny UI 停止任务'
      }
      const coordinator = serviceOf(ctx, 'bunnyCoordinator')
      if (coordinator === null || (typeof coordinator.continueTask !== 'function' && typeof coordinator.cancelTask !== 'function')) {
        writeJson(response, routeError('UI_COORDINATOR_UNAVAILABLE', 'Step 5B bunnyCoordinator is not composed here'), 409)
        return
      }
      const found = findAssignmentRootSession(ctx, projectionHandle, assignmentId, hintSessionId)
      if (found === null) {
        writeJson(response, routeError('UI_TASK_NOT_FOUND', 'task ' + assignmentId + ' was not found in a live Bunny root session'), 404)
        return
      }
      const agents = serviceOf(ctx, 'agents')
      const rootAgent = agents !== null && typeof agents.get === 'function' ? agents.get(found.sessionId) : undefined
      if (rootAgent === undefined || rootAgent === null) {
        writeJson(response, routeError('UI_ROOT_NOT_LIVE', 'root session ' + found.sessionId + ' is not live'), 409)
        return
      }
      try {
        const result = mode === 'reply'
          ? await coordinator.continueTask(rootAgent, assignmentId, message)
          : await coordinator.cancelTask(rootAgent, assignmentId, reason)
        writeJson(response, {
          ok: true,
          route: routeName,
          assignmentId,
          rootSessionId: found.sessionId,
          result,
          resultMode: result?.mode ?? null,
          resultStatus: result?.status ?? null,
          taskSessionId: result?.taskSessionId ?? found.assignment?.sessionId ?? null,
          cancelled: result?.cancelled === true,
        }, 200)
      } catch (error) {
        const status = error?.code === 'BUNNY_TASK_TERMINAL' ? 409 : 409
        writeJson(response, routeError(typeof error?.code === 'string' ? error.code : capabilityCode, errorText(error)), status)
      }
    }

    ctx.effect(() => server.register({
      kind: 'exact',
      path: TASK_REPLY_PATH,
      handler: async (request, response) => {
        try {
          await taskAction(request, response, 'reply')
        } catch (error) {
          writeJson(response, routeError('UI_TASK_REPLY_FAILED', errorText(error)), 503)
        }
      },
    }), 'dsh-plugin-ui: task reply route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: TASK_STOP_PATH,
      handler: async (request, response) => {
        try {
          await taskAction(request, response, 'stop')
        } catch (error) {
          writeJson(response, routeError('UI_TASK_STOP_FAILED', errorText(error)), 503)
        }
      },
    }), 'dsh-plugin-ui: task stop route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: OVERVIEW_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          writeJson(response, { ok: false, error: { code: 'UI_METHOD_NOT_ALLOWED', message: 'GET only' } }, 405)
          return
        }
        overviewRequests += 1
        try {
          const collected = await collectHostSources(ctx, projectionHandle)
          if (collected.errors.length > 0) {
            writeJson(response, {
              ok: false,
              retryable: true,
              error: { code: 'UI_OVERVIEW_FAILED', message: collected.errors[0].message },
              errors: collected.errors,
            }, 503)
            return
          }
          const totals = { spaces: 0, items: 0, tasks: 0, waiting: 0, needsYou: 0, library: 0, deliverables: 0, evidence: 0 }
          const sources = collected.sources.map((source) => {
            const counts = uiCounts(source.state)
            for (const key of Object.keys(totals)) totals[key] += counts[key] ?? 0
            return {
              sessionId: source.sessionId,
              revision: source.state.revision,
              counts,
              items: (source.state.itemOrder ?? []).map((id) => source.state.items[id]?.title).filter(Boolean),
              tasks: (source.state.assignmentOrder ?? []).map((id) => ({ id, title: source.state.assignments[id]?.title, status: source.state.assignments[id]?.status })).filter((entry) => entry.title),
            }
          })
          writeJson(response, { ok: true, plugin: name, key: PROJECTION_KEY, sources, totals, warnings: collected.warnings }, 200)
        } catch (error) {
          writeJson(response, {
            ok: false,
            retryable: true,
            error: { code: 'UI_OVERVIEW_FAILED', message: errorText(error) },
          }, 503)
        }
      },
    }), 'dsh-plugin-ui: overview route')

    const projectErrorBody = (error, fallbackCode) => {
      const code = error instanceof ProjectError ? error.code : fallbackCode
      const retryable = code === UI_PROJECT_ERROR_CODES.CAPABILITY
        || code === UI_PROJECT_ERROR_CODES.PRESET_MISSING
        || code === UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED
        || code === UI_PROJECT_ERROR_CODES.PIN_FAILED
      return {
        status: projectErrorStatus(code),
        body: {
          ok: false,
          retryable,
          error: {
            code,
            message: errorText(error),
            ...(error instanceof ProjectError && error.details !== undefined ? { details: error.details } : {}),
          },
        },
      }
    }

    ctx.effect(() => server.register({
      kind: 'exact',
      path: PROJECTS_PATH,
      handler: async (request, response) => {
        if (request.method !== 'GET') {
          writeJson(response, { ok: false, error: { code: 'UI_METHOD_NOT_ALLOWED', message: 'GET only' } }, 405)
          return
        }
        projectRequests += 1
        try {
          writeJson(response, await projectRoutePayload(ctx, projectStore), 200)
        } catch (error) {
          const failure = projectErrorBody(error, 'UI_PROJECT_STATE_FAILED')
          writeJson(response, failure.body, failure.status)
        }
      },
    }), 'dsh-plugin-ui: projects route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: PROJECT_SYNC_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          writeJson(response, { ok: false, error: { code: 'UI_METHOD_NOT_ALLOWED', message: 'POST only' } }, 405)
          return
        }
        try {
          const body = await readJsonBody(request)
          projectSyncs += 1
          const report = await projectStore.reconcile({ reason: typeof body.reason === 'string' ? body.reason : 'sync' })
          const { snapshot: _snapshot, ...reportSummary } = report
          writeJson(response, await projectRoutePayload(ctx, projectStore, { report: reportSummary }), 200)
        } catch (error) {
          const failure = projectErrorBody(error, 'UI_PROJECT_SYNC_FAILED')
          writeJson(response, failure.body, failure.status)
        }
      },
    }), 'dsh-plugin-ui: projects sync route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: PROJECT_ACTION_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          writeJson(response, { ok: false, error: { code: 'UI_METHOD_NOT_ALLOWED', message: 'POST only' } }, 405)
          return
        }
        try {
          const body = await readJsonBody(request)
          const action = typeof body.action === 'string' ? body.action : ''
          if (!PROJECT_ACTIONS.includes(action)) {
            throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'action must be one of ' + PROJECT_ACTIONS.join(', '))
          }
          const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : ''
          if (workspaceId.trim() === '') {
            throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'workspaceId is required')
          }
          projectActions += 1
          let result
          let report = null
          if (action === 'enable') {
            result = await projectStore.enable(workspaceId)
            report = await projectStore.reconcile({ reason: 'after-enable' })
          } else if (action === 'disable') {
            result = await projectStore.disable(workspaceId)
          } else if (action === 'settings') {
            result = await projectStore.updateSettings(workspaceId, body.patch)
            report = await projectStore.reconcile({ reason: 'after-settings' })
          } else if (action === 'link-item') {
            result = await projectStore.linkItem(workspaceId, body.item)
          } else {
            result = await projectStore.unlinkItem(workspaceId, body.item)
          }
          const { snapshot: _resultSnapshot, ...resultSummary } = result
          const reportSummary = report === null
            ? null
            : (({ snapshot: _reportSnapshot, ...rest }) => rest)(report)
          writeJson(response, await projectRoutePayload(ctx, projectStore, {
            action,
            result: resultSummary,
            report: reportSummary,
          }), 200)
        } catch (error) {
          const failure = projectErrorBody(error, 'UI_PROJECT_ACTION_FAILED')
          writeJson(response, failure.body, failure.status)
        }
      },
    }), 'dsh-plugin-ui: projects action route')
  })
}
