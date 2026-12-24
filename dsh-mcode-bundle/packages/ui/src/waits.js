/**
 * Pure wait/read-model helpers for the background wait and monitor panels.
 *
 * Consumer-only module: derives human labels, wait grouping and task wait
 * classification from the existing ui wire view and optional Step 5A
 * wait/monitor contracts. No model tools, no session-event writes.
 */

export const UI_WAIT_KINDS = Object.freeze([
  'agent-idle', 'inbox', 'job', 'approval', 'question', 'monitor',
])

export const UI_WAIT_DEFAULT_TIMEOUT_MS = 300000
export const UI_WAIT_MAX_RECORDS = 100

export const UI_WAIT_GROUP_KINDS = Object.freeze([
  'agent-idle', 'job', 'inbox', 'monitor', 'monitor-job', 'queue', 'approval', 'question', 'unknown',
])

export const WAIT_KIND_LABELS = Object.freeze({
  'agent-idle': '任务会话空闲',
  inbox: '任务消息',
  job: '后台任务结束',
  monitor: '后台任务消息',
  approval: '等你确认',
  question: '等你回答',
  'monitor-job': '后台任务',
  queue: '任务排队',
  review: '核对等待',
  unknown: '其他等待',
})

export const WAIT_OUTCOME_LABELS = Object.freeze({
  timeout: '已超时',
  interrupted: '已中断（你已介入）',
  'job-settled': '后台任务已结束',
  inbox: '已收到任务消息',
  'agent-idle': '任务会话已空闲',
  approval: '确认已完成',
  question: '回答已完成',
  monitor: '收到后台任务消息',
  error: '已拒绝或出错',
  settled: '已完成',
  cancelled: '已取消',
})

export const WAIT_ERROR_LABELS = Object.freeze({
  WAIT_SELF: '已拒绝：不能等待自己',
  WAIT_CYCLE: '已拒绝：等待关系成环会造成死锁',
  WAIT_ABORTED: '已中止',
  WAIT_CANCELLED: '已取消',
  WAIT_INVALID: '已拒绝：等待参数无效',
  WAIT_TARGET_UNAVAILABLE: '已拒绝：等待对象不可用',
  CAPABILITY_UNAVAILABLE: '所需功能未启用',
})

export const TASK_WAIT_TYPE_LABELS = Object.freeze({
  'agent-idle': '任务会话空闲',
  job: '后台任务结束',
  inbox: '任务消息',
  queue: '任务排队',
  review: '核对等待',
})

const WAITING_TASK_STATUSES = Object.freeze(['queued', 'running', 'review'])

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function boundedText(value, max = 400) {
  if (typeof value !== 'string') return ''
  return value.length > max ? value.slice(0, max) + '…' : value
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** Normalize one wait tool-call argument JSON string/object. */
export function parseWaitCallArgs(raw) {
  let parsed = null
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw) } catch { parsed = null }
  } else if (isObject(raw)) {
    parsed = raw
  }
  const args = isObject(parsed) ? parsed : {}
  const rawKind = typeof args.kind === 'string' && args.kind !== '' ? args.kind : 'unknown'
  const timeoutMs = isPositiveSafeInteger(args.timeout_ms) ? args.timeout_ms : UI_WAIT_DEFAULT_TIMEOUT_MS
  return {
    kind: rawKind,
    target: typeof args.target === 'string' ? args.target : '',
    source: typeof args.source === 'string' ? args.source : '',
    reason: typeof args.reason === 'string' ? args.reason : '',
    timeoutMs,
  }
}

/** Normalize one wait tool/result event into an explicit settled state. */
export function parseWaitResult(data) {
  const eventData = isObject(data) ? data : {}
  const message = isObject(eventData.message) ? eventData.message : {}
  const error = isObject(eventData.error) ? eventData.error : null
  const text = textOfContent(message.content)
  let result = null
  if (text.trim() !== '') {
    try {
      const parsed = JSON.parse(text)
      if (isObject(parsed)) result = parsed
    } catch {
      result = null
    }
  }
  const errorCode = error !== null && typeof error.code === 'string' && error.code !== ''
    ? error.code
    : (result !== null && typeof result.error_code === 'string' ? result.error_code : null)
  const errorName = error !== null && typeof error.name === 'string' ? error.name : null
  const status = error !== null
    ? 'error'
    : (result !== null && typeof result.status === 'string' && result.status !== '' ? result.status : 'settled')
  const detailSource = result !== null && typeof result.detail === 'string'
    ? result.detail
    : (error !== null && typeof error.reason === 'string'
      ? error.reason
      : (error !== null && typeof error.message === 'string'
        ? error.message
        : text))
  const detail = boundedText(detailSource, 500) || (errorCode !== null ? errorCode : '等待已结算')
  return {
    status,
    outcome: status,
    detail,
    errorCode,
    errorName,
    jobStatus: result !== null && typeof result.job_status === 'string' ? result.job_status : null,
    messageSource: result !== null && typeof result.message_source === 'string' ? result.message_source : null,
    messageSummary: result !== null && typeof result.message_summary === 'string' ? boundedText(result.message_summary, 400) : null,
    approvalOutcome: result !== null && typeof result.approval_outcome === 'string' ? result.approval_outcome : null,
    questionOutcome: result !== null && typeof result.question_outcome === 'string' ? result.question_outcome : null,
    monitorEvent: result !== null && typeof result.monitor_event === 'string' ? result.monitor_event : null,
    monitorText: result !== null && typeof result.monitor_text === 'string' ? boundedText(result.monitor_text, 400) : null,
    reason: result !== null && typeof result.reason === 'string' ? result.reason : null,
  }
}

/** Map a settled wait record to its explicit UI outcome bucket. */
export function waitOutcomeBucket(entry) {
  if (!isObject(entry) || entry.state === 'waiting') return 'waiting'
  if (typeof entry.errorCode === 'string' && entry.errorCode !== '') {
    if (entry.errorCode === 'WAIT_CANCELLED') return 'cancelled'
    return 'rejected'
  }
  const status = String(entry.status ?? entry.outcome ?? '')
  if (status === 'timeout') return 'timeout'
  if (status === 'interrupted') return 'interrupted'
  if (status === 'error') return 'rejected'
  return 'settled'
}

/** Explicit human label for one wait outcome (never impersonates user pending). */
export function waitOutcomeLabel(entry) {
  if (!isObject(entry) || entry.state === 'waiting') return '等待中'
  if (typeof entry.errorCode === 'string' && entry.errorCode !== '' && WAIT_ERROR_LABELS[entry.errorCode] !== undefined) {
    return WAIT_ERROR_LABELS[entry.errorCode]
  }
  const bucket = waitOutcomeBucket(entry)
  if (bucket === 'cancelled') return WAIT_ERROR_LABELS.WAIT_CANCELLED
  if (bucket === 'rejected') return WAIT_OUTCOME_LABELS.error
  const status = String(entry.status ?? entry.outcome ?? '')
  return WAIT_OUTCOME_LABELS[status] ?? WAIT_OUTCOME_LABELS.settled
}

export function waitKindLabel(kind) {
  return WAIT_KIND_LABELS[kind] ?? String(kind || 'unknown')
}

/** Describe one active wait with object/deadline/reason (bounded, no full transcript). */
export function describeActiveWait(entry, formatTime) {
  const target = typeof entry?.target === 'string' && entry.target !== '' ? entry.target : '(未指定对象)'
  const deadline = formatTime ? (formatTime(entry?.deadlineAt) || '由调用方取消') : String(entry?.deadlineAt ?? '')
  const reason = typeof entry?.reason === 'string' && entry.reason !== '' ? entry.reason : ('等待 ' + waitKindLabel(entry?.kind))
  const timeout = isPositiveSafeInteger(entry?.timeoutMs) ? String(entry.timeoutMs) : '?'
  return ['等待中：' + waitKindLabel(entry?.kind), '对象：' + target, '截止：' + deadline + '（硬上限 ' + timeout + 'ms）', '原因：' + reason].join('\n')
}

/** Describe one settled wait explicitly (timeout / interrupted / cancelled / rejected). */
export function describeSettledWait(entry) {
  const target = typeof entry?.target === 'string' && entry.target !== '' ? entry.target : '(未指定对象)'
  const reason = typeof entry?.reason === 'string' && entry.reason !== '' ? entry.reason : ('等待 ' + waitKindLabel(entry?.kind))
  const label = waitOutcomeLabel(entry)
  const lines = [label, '对象：' + target, '原因：' + reason]
  if (typeof entry?.detail === 'string' && entry.detail !== '') lines.push('说明：' + entry.detail)
  return lines.join('\n')
}

/** Classify a waiting task's primary wait type (strictly separate from needs-you). */
export function taskWaitType(assignment) {
  if (!isObject(assignment) || !WAITING_TASK_STATUSES.includes(assignment.status)) return null
  if (typeof assignment.pendingInput === 'string' && assignment.pendingInput.trim() !== '') return 'inbox'
  if (typeof assignment.jobId === 'string' && assignment.jobId !== '') return 'job'
  if (typeof assignment.sessionId === 'string' && assignment.sessionId !== '') return 'agent-idle'
  return assignment.status === 'review' ? 'review' : 'queue'
}

/** Object/deadline/reason metadata for a waiting task row. */
export function taskWaitMeta(assignment) {
  const type = taskWaitType(assignment)
  if (type === null) return null
  const target = type === 'inbox'
    ? boundedText(String(assignment.pendingInput ?? ''), 120)
    : type === 'job'
      ? String(assignment.jobId ?? '')
      : type === 'agent-idle'
        ? String(assignment.sessionId ?? '')
        : String(assignment.assignmentId ?? '')
  const deadline = '任务终态或取消（无独立硬截止）'
  const reason = type === 'inbox'
    ? '任务输入在 inbox 排队，等待子会话处理'
    : type === 'job'
      ? '等待任务 Job 终态回报'
      : type === 'agent-idle'
        ? '等待任务子代理执行并回报'
        : type === 'review'
          ? '等待核对/复核结算'
          : '等待空闲槽位（FIFO）'
  return {
    type,
    label: TASK_WAIT_TYPE_LABELS[type] ?? type,
    target,
    deadline,
    reason,
    text: ['等待中：' + (TASK_WAIT_TYPE_LABELS[type] ?? type), '对象：' + target, '截止：' + deadline, '原因：' + reason].join('\n')
  }
}

/** True when a task row belongs to waiting groups (never needs-you). */
export function isWaitingTask(assignment) {
  return taskWaitType(assignment) !== null
}

/** Build grouped wait rows from wait entries; preserves input order and empty groups are omitted. */
export function groupWaitsByKind(entries) {
  const buckets = new Map()
  for (const entry of entries ?? []) {
    if (!isObject(entry)) continue
    const kind = typeof entry.kind === 'string' && entry.kind !== '' ? entry.kind : 'unknown'
    if (!buckets.has(kind)) buckets.set(kind, [])
    buckets.get(kind).push(entry)
  }
  const groups = []
  for (const kind of UI_WAIT_GROUP_KINDS) {
    if (buckets.has(kind)) groups.push({ kind, label: waitKindLabel(kind), rows: buckets.get(kind) })
  }
  for (const [kind, rows] of buckets) {
    if (!UI_WAIT_GROUP_KINDS.includes(kind)) groups.push({ kind, label: waitKindLabel(kind), rows })
  }
  return groups
}

/** Overview helper: bounded counts and grouped rows for active/settled waits. */
export function summarizeWaitReadModel(waitEntries, monitors) {
  const entries = Array.isArray(waitEntries) ? waitEntries : []
  const active = entries.filter((entry) => isObject(entry) && entry.state === 'waiting')
  const settled = entries.filter((entry) => isObject(entry) && entry.state !== 'waiting')
  const monitorRows = (Array.isArray(monitors) ? monitors : []).filter(isObject).map((monitor) => ({
    kind: 'monitor-job',
    monitorId: String(monitor.monitorId ?? monitor.jobId ?? ''),
    jobId: String(monitor.jobId ?? monitor.monitorId ?? ''),
    ownerSessionId: String(monitor.ownerSessionId ?? ''),
    label: String(monitor.label ?? ''),
    sourceType: String(monitor.sourceType ?? ''),
    status: String(monitor.status ?? 'running'),
    ttlMs: Number(monitor.ttlMs ?? 0),
    startedAt: Number(monitor.startedAt ?? 0),
    deadlineAt: Number(monitor.expiresAt ?? 0),
    target: String(monitor.label ?? monitor.jobId ?? monitor.monitorId ?? ''),
    reason: '后台监控任务运行中',
  }))
  const activeRows = [...active, ...monitorRows]
  return {
    activeRows,
    settledRows: settled,
    monitorRows,
    counts: {
      activeWaitCalls: active.length,
      settledWaitCalls: settled.length,
      monitors: monitorRows.length,
      activeTotal: activeRows.length,
    },
    groups: groupWaitsByKind(activeRows),
  }
}

/** Count active waits for one session row badge; never includes needs-you items. */
export function waitBadgeInfo(state, waitingTaskCount) {
  const entries = Array.isArray(state?.waitCallOrder)
    ? state.waitCallOrder.map((id) => state.waitCalls?.[id]).filter(isObject)
    : []
  const activeCalls = entries.filter((entry) => entry.state === 'waiting').length
  const pendingNotifications = 0
  const active = activeCalls
  const tasks = Number.isFinite(waitingTaskCount) ? waitingTaskCount : 0
  return {
    activeWaitCalls: activeCalls,
    pendingNotifications,
    active,
    waitingTasks: tasks,
    totalWait: active + tasks,
  }
}
