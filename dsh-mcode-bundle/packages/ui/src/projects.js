/**
 * 每个工作区内置 Bunny 的状态机与持久化。
 *
 * 纯宿主侧模块：不引入 Cordis、不写模型可见事件、无定时器。它在插件自有
 * JSON 文件中保存工作区关联记录、工作区生命周期清理、跨项目事项关联与
 * 卸载清理。创建/重命名/置顶/取消置顶等原生动作都通过注入的适配器调用
 * 公开 dsh 服务完成，便于单元测试覆盖状态转换。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const PROJECT_STATE_VERSION = 1
export const PROJECT_BUNNY_PRESET = 'bunny'
export const PROJECT_RULES_MAX_CHARS = 2000
export const PROJECT_SESSION_TITLE_PREFIX = '内置 Bunny：'

export const UI_PROJECT_ERROR_CODES = Object.freeze({
  WORKSPACE_NOT_FOUND: 'UI_WORKSPACE_NOT_FOUND',
  PROJECT_NOT_FOUND: 'UI_PROJECT_NOT_FOUND',
  SETTING_FORBIDDEN: 'UI_PROJECT_SETTING_FORBIDDEN',
  PRESET_MISSING: 'UI_PROJECT_PRESET_MISSING',
  CAPABILITY: 'UI_PROJECT_CAPABILITY_UNAVAILABLE',
  INVALID: 'UI_PROJECT_INVALID',
  SESSION_CREATE_FAILED: 'UI_PROJECT_SESSION_CREATE_FAILED',
  PIN_FAILED: 'UI_PROJECT_PIN_FAILED',
})

export class ProjectError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'ProjectError'
    this.code = code
    this.details = details
  }
}

const ALLOWED_SETTING_KEYS = new Set(['rules'])
const FORBIDDEN_SETTING_KEYS = new Set([
  'alwaysAllow',
  'always_allow',
  'planReview',
  'plan_review',
  'identity',
  'credentials',
  'credential',
  'preferences',
  'preferenceTimeoutMs',
  'autoApprove',
  'auto_approve',
  'permissionMode',
  'permissionPreset',
  'sandbox',
  'highAutonomy',
  'high_autonomy',
])

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value, subject) {
  if (!isObject(value)) throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be an object')
  return value
}

function requireString(value, subject, allowEmpty = false) {
  if (typeof value !== 'string') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a string')
  if (!allowEmpty && value.trim() === '') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a non-empty string')
  return value
}

function optionalString(value, subject, fallback = '') {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a string')
  return value
}

function nullableString(value, subject) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be null or a string')
  return value
}

function nonNegativeInt(value, subject, fallback = 0) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a non-negative safe integer')
  }
  return value
}

function positiveInt(value, subject, fallback = 1) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a positive safe integer')
  }
  return value
}

function bool(value, subject, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, subject + ' must be a boolean')
  return value
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Normalize a bounded project rules text preference (no control-plane semantics). */
export function normalizeProjectRules(value) {
  if (typeof value !== 'string') throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'project rules must be a string')
  const chars = Array.from(value)
  if (chars.length <= PROJECT_RULES_MAX_CHARS) return value
  return chars.slice(0, PROJECT_RULES_MAX_CHARS).join('')
}

/**
 * Validate a project settings patch. Only safe presentation preferences are
 * accepted; any attempt to relax the security baseline is rejected.
 */
export function normalizeProjectSettingsPatch(patch) {
  if (patch === undefined || patch === null) return {}
  if (!isObject(patch)) throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'project settings patch must be an object')
  const out = {}
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_SETTING_KEYS.has(key)) {
      throw new ProjectError(
        UI_PROJECT_ERROR_CODES.SETTING_FORBIDDEN,
        'project setting "' + key + '" is not editable here',
        { key },
      )
    }
    if (!ALLOWED_SETTING_KEYS.has(key)) {
      throw new ProjectError(
        UI_PROJECT_ERROR_CODES.SETTING_FORBIDDEN,
        'project setting "' + key + '" is not an allowed UI presentation preference',
        { key, allowed: [...ALLOWED_SETTING_KEYS] },
      )
    }
    if (key === 'rules') {
      out.rules = normalizeProjectRules(patch.rules)
    }
  }
  return out
}

/** Build the special native title for a project Bunny session. */
export function projectSessionTitle(workspaceTitle) {
  const label = typeof workspaceTitle === 'string' && workspaceTitle.trim() !== '' ? workspaceTitle.trim() : '项目'
  return PROJECT_SESSION_TITLE_PREFIX + label
}

function normalizeItemLink(value) {
  const link = requireObject(value, 'ui project item link')
  return {
    itemId: requireString(link.itemId, 'ui project item link.itemId'),
    sourceSessionId: requireString(link.sourceSessionId, 'ui project item link.sourceSessionId'),
    title: requireString(link.title, 'ui project item link.title'),
    sourceWorkspaceId: optionalString(link.sourceWorkspaceId, 'ui project item link.sourceWorkspaceId', ''),
    sourceWorkspacePath: optionalString(link.sourceWorkspacePath, 'ui project item link.sourceWorkspacePath', ''),
    createdAt: nonNegativeInt(link.createdAt, 'ui project item link.createdAt'),
  }
}

function normalizeProjectRecord(value) {
  const p = requireObject(value, 'ui project record')
  if (p.version !== PROJECT_STATE_VERSION) {
    throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'ui project record.version must be ' + PROJECT_STATE_VERSION)
  }
  const settings = isObject(p.settings) ? p.settings : {}
  const links = Array.isArray(p.itemLinks) ? p.itemLinks.map(normalizeItemLink) : []
  const record = {
    version: PROJECT_STATE_VERSION,
    workspaceId: requireString(p.workspaceId, 'ui project record.workspaceId'),
    workspacePath: optionalString(p.workspacePath, 'ui project record.workspacePath', ''),
    workspaceTitle: optionalString(p.workspaceTitle, 'ui project record.workspaceTitle', ''),
    enabled: bool(p.enabled, 'ui project record.enabled', false),
    sessionId: nullableString(p.sessionId, 'ui project record.sessionId'),
    preset: optionalString(p.preset, 'ui project record.preset', PROJECT_BUNNY_PRESET),
    sessionTitle: optionalString(p.sessionTitle, 'ui project record.sessionTitle', ''),
    managedPin: bool(p.managedPin, 'ui project record.managedPin', false),
    pinnedByPlugin: bool(p.pinnedByPlugin, 'ui project record.pinnedByPlugin', false),
    userUnpinned: bool(p.userUnpinned, 'ui project record.userUnpinned', false),
    archived: bool(p.archived, 'ui project record.archived', false),
    settings: { rules: normalizeProjectRules(optionalString(settings.rules, 'ui project record.settings.rules', '')) },
    provisionError: optionalString(p.provisionError, 'ui project record.provisionError', ''),
    itemLinks: links,
    createdAt: nonNegativeInt(p.createdAt, 'ui project record.createdAt'),
    updatedAt: nonNegativeInt(p.updatedAt, 'ui project record.updatedAt'),
    revision: positiveInt(p.revision, 'ui project record.revision'),
  }
  return record
}

function normalizeRetiredRecord(value) {
  const record = normalizeProjectRecord({ ...value, version: PROJECT_STATE_VERSION })
  return {
    ...record,
    retiredAt: nonNegativeInt(value.retiredAt, 'ui retired record.retiredAt'),
    retiredReason: optionalString(value.retiredReason, 'ui retired record.retiredReason', 'workspace-deleted'),
  }
}

function normalizeState(value) {
  const state = requireObject(value, 'ui project state')
  if (state.version !== PROJECT_STATE_VERSION) {
    throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'ui project state.version must be ' + PROJECT_STATE_VERSION)
  }
  const projects = {}
  if (isObject(state.projects)) {
    for (const [workspaceId, record] of Object.entries(state.projects)) {
      const normalized = normalizeProjectRecord(record)
      if (normalized.workspaceId !== workspaceId) {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'ui project state key mismatch for ' + workspaceId)
      }
      projects[workspaceId] = normalized
    }
  }
  const retiredProjects = Array.isArray(state.retiredProjects) ? state.retiredProjects.map(normalizeRetiredRecord) : []
  return {
    version: PROJECT_STATE_VERSION,
    projects,
    retiredProjects,
    updatedAt: nonNegativeInt(state.updatedAt, 'ui project state.updatedAt', 0),
  }
}

function emptyState() {
  return { version: PROJECT_STATE_VERSION, projects: {}, retiredProjects: [], updatedAt: 0 }
}

function defaultProjectRecord(workspace, now) {
  return {
    version: PROJECT_STATE_VERSION,
    workspaceId: workspace.workspaceId,
    workspacePath: workspace.path,
    workspaceTitle: workspace.title,
    enabled: true,
    sessionId: null,
    preset: PROJECT_BUNNY_PRESET,
    sessionTitle: '',
    managedPin: false,
    pinnedByPlugin: false,
    userUnpinned: false,
    archived: false,
    settings: { rules: '' },
    provisionError: '',
    itemLinks: [],
    createdAt: now,
    updatedAt: now,
    revision: 1,
  }
}

/**
 * Decide whether a task targeting another project is allowed: only a same
 * workspace item, an explicit user override, or an existing item association
 * can cross projects.
 */
export function crossProjectDecision(input = {}) {
  const itemWorkspaceId = typeof input.itemWorkspaceId === 'string' ? input.itemWorkspaceId : ''
  const itemWorkspacePath = typeof input.itemWorkspacePath === 'string' ? input.itemWorkspacePath : ''
  const targetWorkspaceId = typeof input.targetWorkspaceId === 'string' ? input.targetWorkspaceId : ''
  const targetWorkspacePath = typeof input.targetWorkspacePath === 'string' ? input.targetWorkspacePath : ''
  const sameById = itemWorkspaceId !== '' && targetWorkspaceId !== '' && itemWorkspaceId === targetWorkspaceId
  const sameByPath = itemWorkspacePath !== '' && targetWorkspacePath !== '' && itemWorkspacePath === targetWorkspacePath
  if (sameById || sameByPath) return { allowed: true, reason: 'same-workspace' }
  if (input.explicitUserOverride === true) return { allowed: true, reason: 'explicit-user-override' }
  const links = Array.isArray(input.links) ? input.links : []
  const associated = links.some((link) => {
    if (!isObject(link)) return false
    if (targetWorkspaceId !== '' && String(link.workspaceId || link.targetWorkspaceId || '') === targetWorkspaceId) return true
    if (targetWorkspacePath !== '' && String(link.workspacePath || link.targetWorkspacePath || '') === targetWorkspacePath) return true
    return false
  })
  if (associated) return { allowed: true, reason: 'item-association' }
  return { allowed: false, reason: 'cross-project-requires-item-association-or-explicit-user' }
}

/**
 * 内置 Bunny 记录存储。所有写操作通过单一 Promise 队列串行执行，避免并发
 * 宿主动作交错修改状态或文件。
 */
export class ProjectBunnyStore {
  constructor(options = {}) {
    this.path = typeof options.path === 'string' ? options.path : ''
    this.adapter = options.adapter ?? null
    this.clock = typeof options.clock === 'function' ? options.clock : () => Date.now()
    this.probe = typeof options.probe === 'function' ? options.probe : () => {}
    this.data = emptyState()
    this.loaded = false
    this.loadError = null
    this.queue = Promise.resolve()
    this.tempCounter = 0
  }

  enqueue(operation) {
    const next = this.queue.then(operation, operation)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  load() {
    if (this.loaded) return this.snapshot()
    if (this.path !== '' && existsSync(this.path)) {
      try {
        const parsed = JSON.parse(readFileSync(this.path, 'utf8'))
        this.data = normalizeState(parsed)
      } catch (error) {
        this.loadError = error instanceof Error ? error.message : String(error)
        this.data = emptyState()
        this.probe({ event: 'project-store-load-error', reason: this.loadError })
      }
    }
    this.loaded = true
    return this.snapshot()
  }

  save() {
    if (this.path === '') return
    mkdirSync(dirname(this.path), { recursive: true })
    this.tempCounter += 1
    const temp = this.path + '.tmp-' + process.pid + '-' + this.tempCounter
    writeFileSync(temp, JSON.stringify(this.data, null, 2) + '\n', 'utf8')
    renameSync(temp, this.path)
  }

  snapshot() {
    const projects = Object.values(this.data.projects).map((record) => cloneJson(record))
    const byId = {}
    const bySessionId = {}
    for (const project of projects) {
      byId[project.workspaceId] = project
      if (project.sessionId) bySessionId[project.sessionId] = project
    }
    const itemLinks = []
    for (const project of projects) {
      for (const link of project.itemLinks) {
        itemLinks.push({
          targetWorkspaceId: project.workspaceId,
          targetWorkspaceTitle: project.workspaceTitle,
          targetWorkspacePath: project.workspacePath,
          ...cloneJson(link),
        })
      }
    }
    return {
      version: PROJECT_STATE_VERSION,
      projects,
      byId,
      bySessionId,
      itemLinks,
      retiredProjects: this.data.retiredProjects.map((record) => cloneJson(record)),
      updatedAt: this.data.updatedAt,
      loadError: this.loadError,
    }
  }

  getProject(workspaceId) {
    const record = this.data.projects[String(workspaceId ?? '')]
    return record === undefined ? null : cloneJson(record)
  }

  getProjectBySession(sessionId) {
    const id = String(sessionId ?? '')
    if (id === '') return null
    for (const record of Object.values(this.data.projects)) {
      if (record.sessionId === id) return cloneJson(record)
    }
    return null
  }

  requireProject(workspaceId) {
    const id = String(workspaceId ?? '')
    const record = this.data.projects[id]
    if (record === undefined) {
      throw new ProjectError(UI_PROJECT_ERROR_CODES.PROJECT_NOT_FOUND, 'no project configuration for workspace ' + id, { workspaceId: id })
    }
    return record
  }

  requireAdapter() {
    if (this.adapter === null || this.adapter === undefined) {
      throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'native workspace/session capabilities are unavailable in this profile')
    }
    return this.adapter
  }

  async workspaceInfo(adapter, workspaceId) {
    const workspace = await adapter.getWorkspace(workspaceId)
    if (workspace === undefined || workspace === null) {
      throw new ProjectError(UI_PROJECT_ERROR_CODES.WORKSPACE_NOT_FOUND, 'workspace ' + workspaceId + ' is not registered', { workspaceId })
    }
    return {
      workspaceId: String(workspace.workspaceId ?? workspace.id ?? workspaceId),
      title: typeof workspace.title === 'string' ? workspace.title : '',
      path: typeof workspace.path === 'string' ? workspace.path : '',
      sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
    }
  }

  async nativeSets(adapter) {
    const pinned = typeof adapter.pinnedSessionIds === 'function' ? await adapter.pinnedSessionIds() : []
    const archived = typeof adapter.archivedSessionIds === 'function' ? await adapter.archivedSessionIds() : []
    return {
      pinnedSet: new Set((Array.isArray(pinned) ? pinned : []).map(String)),
      archivedSet: new Set((Array.isArray(archived) ? archived : []).map(String)),
    }
  }

  touch(record, now) {
    record.updatedAt = now
    record.revision += 1
  }

    async provisionRecord(adapter, workspace, record, now, warnings) {
    if (typeof adapter.assertPreset === 'function') {
      try {
        await adapter.assertPreset(PROJECT_BUNNY_PRESET)
      } catch (error) {
        if (error instanceof ProjectError) throw error
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.PRESET_MISSING,
          'Bunny preset is required to create a project Bunny session: ' + (error instanceof Error ? error.message : String(error)),
          { preset: PROJECT_BUNNY_PRESET },
        )
      }
    }
    const sets = await this.nativeSets(adapter)
    let sessionId = record.sessionId ?? null
    let sessionTitle = record.sessionTitle ?? ''
    const archived = sessionId !== null && sets.archivedSet.has(sessionId)
    const missing = sessionId === null || !workspace.sessionIds.includes(sessionId) || archived
    let createdSession = false
    if (missing) {
      let created
      try {
        created = await adapter.createSession({ workspaceId: workspace.workspaceId, agentPreset: PROJECT_BUNNY_PRESET })
      } catch (error) {
        if (error instanceof ProjectError) throw error
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED,
          'failed to create project Bunny session: ' + (error instanceof Error ? error.message : String(error)),
          { workspaceId: workspace.workspaceId, preset: PROJECT_BUNNY_PRESET },
        )
      }
      sessionId = String(created?.sessionId ?? '')
      if (sessionId === '') {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED, 'session creation returned no sessionId', { workspaceId: workspace.workspaceId })
      }
      if (created?.agentPreset !== PROJECT_BUNNY_PRESET) {
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.PRESET_MISSING,
          'project Bunny session was created without the Bunny preset (got ' + String(created?.agentPreset) + ')',
          { workspaceId: workspace.workspaceId, preset: PROJECT_BUNNY_PRESET, actual: created?.agentPreset ?? null },
        )
      }
      createdSession = true
      sessionTitle = projectSessionTitle(workspace.title)
      try {
        const accepted = await adapter.renameSession(sessionId, sessionTitle)
        if (typeof accepted === 'string' && accepted !== '') sessionTitle = accepted
      } catch (error) {
        warnings.push('session title rename failed: ' + (error instanceof Error ? error.message : String(error)))
      }
    } else {
      const desiredTitle = projectSessionTitle(workspace.title)
      if (sessionTitle === '' || sessionTitle !== desiredTitle || record.workspaceTitle !== workspace.title) {
        sessionTitle = desiredTitle
        try {
          const accepted = await adapter.renameSession(sessionId, sessionTitle)
          if (typeof accepted === 'string' && accepted !== '') sessionTitle = accepted
        } catch (error) {
          warnings.push('session title rename failed: ' + (error instanceof Error ? error.message : String(error)))
        }
      }
    }
    let seeded = null
    if (typeof adapter.seedVisible === 'function') {
      try {
        seeded = await adapter.seedVisible(sessionId)
        if (seeded !== null && seeded !== undefined && seeded.deferred !== true) {
          if (seeded.seeded === false && seeded.reason) warnings.push('visible seed unavailable: ' + String(seeded.reason))
          if (seeded.live === false) warnings.push('session is not live; visible seed not applied')
        }
      } catch (error) {
        warnings.push('visible seed failed: ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    let pinnedNow = false
    try {
      const freshSets = await this.nativeSets(adapter)
      pinnedNow = freshSets.pinnedSet.has(sessionId)
    } catch {
      pinnedNow = false
    }
    if (!pinnedNow && typeof adapter.pinSession === 'function') {
      try {
        await adapter.pinSession(sessionId)
        pinnedNow = true
      } catch (error) {
        warnings.push('native pin failed: ' + (error instanceof Error ? error.message : String(error)))
      }
    }
    record.workspaceId = workspace.workspaceId
    record.workspacePath = workspace.path
    record.workspaceTitle = workspace.title
    record.enabled = true
    record.sessionId = sessionId
    record.preset = PROJECT_BUNNY_PRESET
    record.sessionTitle = sessionTitle
    record.managedPin = pinnedNow
    record.pinnedByPlugin = pinnedNow
    record.userUnpinned = false
    record.archived = false
    record.provisionError = ''
    this.touch(record, now)
    return { createdSession, reusedSession: !createdSession, pinned: pinnedNow, seeded, warnings }
  }

  /** Built-in default for every registered Workspace: create/reuse a Bunny-preset session, seed it visible, and keep it pinned. */
  enable(workspaceId) {
    return this.enqueue(async () => {
      const adapter = this.requireAdapter()
      const workspace = await this.workspaceInfo(adapter, workspaceId)
      const now = this.clock()
      let record = this.data.projects[workspace.workspaceId] ?? null
      if (record === null) {
        record = defaultProjectRecord(workspace, now)
        this.data.projects[workspace.workspaceId] = record
      } else {
        record.enabled = true
      }
      const warnings = []
      let result
      try {
        result = await this.provisionRecord(adapter, workspace, record, now, warnings)
      } catch (error) {
        record.provisionError = error instanceof Error ? error.message : String(error)
        record.updatedAt = now
        record.revision += 1
        this.data.updatedAt = now
        this.save()
        throw error
      }
      this.data.updatedAt = now
      this.save()
      this.probe({ event: 'project-enable', workspaceId: record.workspaceId, sessionId: record.sessionId, createdSession: result.createdSession, pinned: result.pinned, seeded: result.seeded?.seeded === true })
      return {
        changed: true,
        createdSession: result.createdSession,
        reusedSession: result.reusedSession,
        project: cloneJson(record),
        warnings,
        snapshot: this.snapshot(),
      }
    })
  }

  /** Stop built-in handling for this Workspace: drop only plugin-managed pin, keep session and data. */
  disable(workspaceId) {
    return this.enqueue(async () => {
      const id = String(workspaceId ?? '')
      const adapter = this.adapter
      const now = this.clock()
      let record = this.data.projects[id]
      if (record === undefined) {
        if (adapter === null || adapter === undefined) {
          throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'native workspace capabilities are unavailable')
        }
        let workspace
        try {
          workspace = await this.workspaceInfo(adapter, id)
        } catch (error) {
          throw error
        }
        record = defaultProjectRecord(workspace, now)
        record.enabled = false
        this.data.projects[id] = record
        this.data.updatedAt = now
        this.save()
        this.probe({ event: 'project-disable', workspaceId: id, sessionId: null, warnings: 0 })
        return { changed: true, project: cloneJson(record), warnings: [], snapshot: this.snapshot() }
      }
      if (!record.enabled && !record.managedPin && !record.pinnedByPlugin) {
        return { changed: false, project: cloneJson(record), snapshot: this.snapshot() }
      }
      const warnings = []
      if (record.sessionId && (record.managedPin || record.pinnedByPlugin) && adapter && typeof adapter.unpinSession === 'function') {
        try {
          await adapter.unpinSession(record.sessionId)
        } catch (error) {
          warnings.push('native unpin failed: ' + (error instanceof Error ? error.message : String(error)))
        }
      }
      record.enabled = false
      record.managedPin = false
      record.pinnedByPlugin = false
      record.provisionError = ''
      this.touch(record, now)
      this.data.updatedAt = now
      this.save()
      this.probe({ event: 'project-disable', workspaceId: id, sessionId: record.sessionId, warnings: warnings.length })
      return { changed: true, project: cloneJson(record), warnings, snapshot: this.snapshot() }
    })
  }

  /** 只更新项目约定等展示偏好；不接受审批、确认、授权或凭据类设置。 */
  updateSettings(workspaceId, patch) {
    return this.enqueue(async () => {
      const record = this.requireProject(workspaceId)
      const normalized = normalizeProjectSettingsPatch(patch)
      const now = this.clock()
      if (normalized.rules !== undefined) record.settings.rules = normalized.rules
      this.touch(record, now)
      this.data.updatedAt = now
      this.save()
      this.probe({ event: 'project-settings', workspaceId: record.workspaceId, keys: Object.keys(normalized) })
      return { changed: true, project: cloneJson(record), snapshot: this.snapshot() }
    })
  }

  /** Associate a ledger item (possibly from another project) with this project. */
  linkItem(workspaceId, item = {}) {
    return this.enqueue(async () => {
      const adapter = this.requireAdapter()
      const record = this.requireProject(workspaceId)
      const workspace = await this.workspaceInfo(adapter, record.workspaceId)
      const itemId = requireString(item.itemId, 'project item link.itemId')
      const sourceSessionId = requireString(item.sourceSessionId, 'project item link.sourceSessionId')
      const title = requireString(item.title, 'project item link.title')
      if (record.itemLinks.some((link) => link.itemId === itemId && link.sourceSessionId === sourceSessionId)) {
        return { changed: false, link: record.itemLinks.find((link) => link.itemId === itemId && link.sourceSessionId === sourceSessionId), project: cloneJson(record), snapshot: this.snapshot() }
      }
      const now = this.clock()
      const link = {
        itemId,
        sourceSessionId,
        title,
        sourceWorkspaceId: optionalString(item.sourceWorkspaceId, 'project item link.sourceWorkspaceId', ''),
        sourceWorkspacePath: optionalString(item.sourceWorkspacePath, 'project item link.sourceWorkspacePath', ''),
        createdAt: now,
      }
      record.itemLinks.push(link)
      record.workspacePath = workspace.path
      record.workspaceTitle = workspace.title
      this.touch(record, now)
      this.data.updatedAt = now
      this.save()
      this.probe({ event: 'project-link-item', workspaceId: record.workspaceId, itemId, sourceSessionId })
      return { changed: true, link: cloneJson(link), project: cloneJson(record), snapshot: this.snapshot() }
    })
  }

  unlinkItem(workspaceId, item = {}) {
    return this.enqueue(async () => {
      const record = this.requireProject(workspaceId)
      const itemId = requireString(item.itemId, 'project item link.itemId')
      const sourceSessionId = requireString(item.sourceSessionId, 'project item link.sourceSessionId')
      const before = record.itemLinks.length
      record.itemLinks = record.itemLinks.filter((link) => !(link.itemId === itemId && link.sourceSessionId === sourceSessionId))
      if (record.itemLinks.length === before) {
        return { changed: false, project: cloneJson(record), snapshot: this.snapshot() }
      }
      const now = this.clock()
      this.touch(record, now)
      this.data.updatedAt = now
      this.save()
      this.probe({ event: 'project-unlink-item', workspaceId: record.workspaceId, itemId, sourceSessionId })
      return { changed: true, project: cloneJson(record), snapshot: this.snapshot() }
    })
  }

  async assertBunnyPreset(adapter) {
    if (typeof adapter.assertPreset !== 'function') return
    try {
      await adapter.assertPreset(PROJECT_BUNNY_PRESET)
    } catch (error) {
      if (error instanceof ProjectError) throw error
      throw new ProjectError(
        UI_PROJECT_ERROR_CODES.PRESET_MISSING,
        'Bunny preset is required to create a project Bunny session: ' + (error instanceof Error ? error.message : String(error)),
        { preset: PROJECT_BUNNY_PRESET },
      )
    }
  }

  /**
   * 归档一个 Bunny 会话并新建干净会话：内置 Project Bunny 记录沿用
   * provisionRecord 的创建、重命名、可见占位与置顶流程；普通 bunny preset
   * 会话则在同 Workspace 新建并写入可见占位，保留旧会话日志与归档条目。
   */
  clearSession(sessionId, options = {}) {
    return this.enqueue(async () => {
      const adapter = this.requireAdapter()
      const oldSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (oldSessionId === '') {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'clearSession requires a sessionId')
      }
      if (typeof adapter.archiveSession !== 'function') {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'workspaceRegistry.archiveSession is unavailable')
      }
      const now = this.clock()
      const warnings = []
      let record = null
      for (const candidate of Object.values(this.data.projects)) {
        if (candidate.sessionId === oldSessionId) {
          record = candidate
          break
        }
      }
      if (record !== null && record.enabled !== false) {
        const workspace = await this.workspaceInfo(adapter, record.workspaceId)
        await this.assertBunnyPreset(adapter)
        await adapter.archiveSession(oldSessionId, { stopActivity: true })
        let result
        try {
          result = await this.provisionRecord(adapter, workspace, record, now, warnings)
        } catch (error) {
          record.provisionError = error instanceof Error ? error.message : String(error)
          this.touch(record, now)
          this.data.updatedAt = now
          this.save()
          throw error
        }
        this.data.updatedAt = now
        this.save()
        this.probe({
          event: 'project-clear',
          workspaceId: record.workspaceId,
          archivedSessionId: oldSessionId,
          sessionId: record.sessionId,
          createdSession: result.createdSession,
          pinned: result.pinned,
        })
        return {
          changed: true,
          archivedSessionId: oldSessionId,
          sessionId: record.sessionId,
          workspaceId: record.workspaceId,
          project: cloneJson(record),
          createdSession: result.createdSession,
          reusedSession: result.reusedSession,
          pinned: result.pinned,
          seeded: result.seeded,
          warnings,
          snapshot: this.snapshot(),
        }
      }
      let workspace = null
      if (typeof adapter.findWorkspaceForSession === 'function') {
        try {
          workspace = await adapter.findWorkspaceForSession(oldSessionId, typeof options.cwd === 'string' ? options.cwd : '')
        } catch {
          workspace = null
        }
      }
      const cwd = workspace !== null && typeof workspace.path === 'string' && workspace.path !== ''
        ? workspace.path
        : (typeof options.cwd === 'string' ? options.cwd : '')
      if (workspace === null && cwd === '') {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.CAPABILITY, 'cannot resolve the workspace for this session')
      }
      const existingSets = await this.nativeSets(adapter)
      if (existingSets.archivedSet.has(oldSessionId)) {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.INVALID, 'session is already archived')
      }
      await this.assertBunnyPreset(adapter)
      await adapter.archiveSession(oldSessionId, { stopActivity: true })
      const request = workspace !== null
        ? { workspaceId: workspace.workspaceId, agentPreset: PROJECT_BUNNY_PRESET }
        : { cwd, agentPreset: PROJECT_BUNNY_PRESET }
      let created
      try {
        created = await adapter.createSession(request)
      } catch (error) {
        if (error instanceof ProjectError) throw error
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED,
          'failed to create project Bunny session: ' + (error instanceof Error ? error.message : String(error)),
          { workspaceId: workspace?.workspaceId ?? null, preset: PROJECT_BUNNY_PRESET },
        )
      }
      const newSessionId = String(created?.sessionId ?? '')
      if (newSessionId === '') {
        throw new ProjectError(UI_PROJECT_ERROR_CODES.SESSION_CREATE_FAILED, 'session creation returned no sessionId', { workspaceId: workspace?.workspaceId ?? null })
      }
      if (created?.agentPreset !== PROJECT_BUNNY_PRESET) {
        throw new ProjectError(
          UI_PROJECT_ERROR_CODES.PRESET_MISSING,
          'session was created without the Bunny preset (got ' + String(created?.agentPreset) + ')',
          { workspaceId: workspace?.workspaceId ?? null, preset: PROJECT_BUNNY_PRESET, actual: created?.agentPreset ?? null },
        )
      }
      let seeded = null
      if (typeof adapter.seedVisible === 'function') {
        try {
          seeded = await adapter.seedVisible(newSessionId)
          if (seeded !== null && seeded !== undefined && seeded.deferred !== true) {
            if (seeded.seeded === false && seeded.reason) warnings.push('visible seed unavailable: ' + String(seeded.reason))
            if (seeded.live === false) warnings.push('session is not live; visible seed not applied')
          }
        } catch (error) {
          warnings.push('visible seed failed: ' + (error instanceof Error ? error.message : String(error)))
        }
      }
      this.probe({
        event: 'clear-session',
        workspaceId: workspace?.workspaceId ?? '',
        archivedSessionId: oldSessionId,
        sessionId: newSessionId,
        createdSession: true,
        project: false,
      })
      return {
        changed: true,
        archivedSessionId: oldSessionId,
        sessionId: newSessionId,
        workspaceId: workspace?.workspaceId ?? '',
        createdSession: true,
        reusedSession: false,
        pinned: false,
        seeded,
        warnings,
        snapshot: this.snapshot(),
      }
    })
  }

  /**
   * 在工作区打开、列表同步与生命周期变化时，对齐项目记录与原生会话/置顶状态：
   * 已启用但取消置顶或被归档的会话重新创建、写入可见占位并置顶。
   */
  reconcile(options = {}) {
    return this.enqueue(async () => {
      const adapter = this.requireAdapter()
      const reason = typeof options.reason === 'string' && options.reason !== '' ? options.reason : 'sync'
      const workspaces = await adapter.listWorkspaces()
      const workspaceMap = new Map()
      for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
        const id = String(workspace.workspaceId ?? workspace.id ?? '')
        if (id === '') continue
        workspaceMap.set(id, {
          workspaceId: id,
          title: typeof workspace.title === 'string' ? workspace.title : '',
          path: typeof workspace.path === 'string' ? workspace.path : '',
          sessionIds: Array.isArray(workspace.sessionIds) ? workspace.sessionIds.map(String) : [],
        })
      }
      const sets = await this.nativeSets(adapter)
      const now = this.clock()
      const events = []
      const warnings = []
      let changed = false
      for (const workspaceId of Object.keys(this.data.projects)) {
        if (workspaceMap.has(workspaceId)) continue
        const record = this.data.projects[workspaceId]
        if (record.sessionId && (record.managedPin || record.pinnedByPlugin)) {
          try {
            await adapter.unpinSession(record.sessionId)
            events.push('unpinned-managed:' + workspaceId)
          } catch (error) {
            warnings.push('unpin on workspace delete failed: ' + (error instanceof Error ? error.message : String(error)))
          }
        }
        const retired = { ...cloneJson(record), retiredAt: now, retiredReason: 'workspace-deleted' }
        this.data.retiredProjects.push(retired)
        delete this.data.projects[workspaceId]
        events.push('retired:' + workspaceId)
        changed = true
      }
      for (const workspace of workspaceMap.values()) {
        const workspaceId = workspace.workspaceId
        let record = this.data.projects[workspaceId]
        if (record === undefined) {
          record = defaultProjectRecord(workspace, now)
          this.data.projects[workspaceId] = record
          events.push('created:' + workspaceId)
          changed = true
        }
        if (record.workspaceTitle !== workspace.title || record.workspacePath !== workspace.path) {
          record.workspaceTitle = workspace.title
          record.workspacePath = workspace.path
          events.push('workspace-updated:' + workspaceId)
          changed = true
        }
        if (!record.enabled) continue
        try {
          const result = await this.provisionRecord(adapter, workspace, record, now, warnings)
          if (result.createdSession) events.push('session-created:' + workspaceId)
          if (result.seeded && result.seeded.seeded === true) events.push('visible-seeded:' + workspaceId)
          if (result.pinned) events.push('pinned:' + workspaceId)
          if (result.reusedSession && sets.archivedSet.has(record.sessionId ?? '')) events.push('replaced-archived:' + workspaceId)
          changed = true
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (record.provisionError !== message) {
            record.provisionError = message
            changed = true
          }
          if (record.sessionId && sets.pinnedSet.has(record.sessionId)) {
            // A failed provisioning pass never hides that this session is already pinned.
            record.pinnedByPlugin = true
          }
          this.touch(record, now)
          warnings.push('provision ' + workspaceId + ': ' + message)
          events.push('provision-error:' + workspaceId)
        }
      }
      if (changed) {
        this.data.updatedAt = now
        this.save()
      }
      this.probe({ event: 'project-sync', reason, changed, events: events.length, warnings: warnings.length })
      return { changed, events, warnings, reason, snapshot: this.snapshot() }
    })
  }

  /**
   * Uninstall cleanup: remove pins this plugin manages, never other native
   * pins, and preserve all project data and session logs.
   */
  cleanupOnUninstall() {
    return this.enqueue(async () => {
      const adapter = this.adapter
      const events = []
      const warnings = []
      const cleanedSessionIds = []
      let changed = false
      for (const record of Object.values(this.data.projects)) {
        if (!record.sessionId) continue
        if (!(record.managedPin || record.pinnedByPlugin)) continue
        if (adapter && typeof adapter.unpinSession === 'function') {
          try {
            await adapter.unpinSession(record.sessionId)
            cleanedSessionIds.push(record.sessionId)
            events.push('unpinned-managed-uninstall:' + record.workspaceId)
            record.pinnedByPlugin = false
            record.managedPin = false
            changed = true
          } catch (error) {
            warnings.push('uninstall unpin failed: ' + (error instanceof Error ? error.message : String(error)))
          }
        }
      }
      if (changed) {
        this.data.updatedAt = this.clock()
        this.save()
      }
      this.probe({ event: 'project-uninstall-cleanup', cleaned: cleanedSessionIds.length, dataPreserved: true })
      return {
        changed,
        cleanedSessionIds,
        events,
        warnings,
        dataPreserved: true,
        projectsCount: Object.keys(this.data.projects).length,
        retiredCount: this.data.retiredProjects.length,
        snapshot: this.snapshot(),
      }
    })
  }
}
