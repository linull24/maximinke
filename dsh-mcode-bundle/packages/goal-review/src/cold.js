/**
 * Cold-session inspection for dsh-plugin-goal-review.
 *
 * "Cold" mirrors Claude Code's "session is done" vs "paused waiting for
 * background work": the owning agent is idle with no pending inbox, no live
 * owned jobs, no running async monitors, no running subagent descendants, no
 * unanswered user question, and no unmatched approval request.
 *
 * Inspection is a synchronous snapshot read performed only from event
 * callbacks. It never polls.
 */

const APPROVAL_DONE_TYPES = new Set(['approval/decided'])

/** Ancestor session ids of one agent from its session header lineage. */
export function sessionAncestors(ctx, agent) {
  const ancestors = []
  const visited = new Set([String(agent?.id ?? '')])
  let header = agent?.session?.header
  while (header?.origin === 'subagent' && header.parentSession !== undefined) {
    const parentId = String(header.parentSession)
    if (visited.has(parentId)) break
    visited.add(parentId)
    ancestors.push(parentId)
    const parent = ctx?.get?.('agents')?.get?.(parentId)
    const parentHeader = parent?.session?.header
    if (parentHeader === undefined) break
    header = parentHeader
  }
  return ancestors
}

function isSubagentDescendant(ctx, candidate, ancestorSessionId) {
  if (candidate?.session?.header?.origin !== 'subagent') return false
  return sessionAncestors(ctx, candidate).includes(String(ancestorSessionId))
}

function inboxPending(agent) {
  if (agent?.inbox?.hasPending === true) return true
  const nextStep = agent?.inbox?.nextStep
  const nextTurn = agent?.inbox?.nextTurn
  return (Array.isArray(nextStep) && nextStep.length > 0) || (Array.isArray(nextTurn) && nextTurn.length > 0)
}

function liveOwnedJobs(ctx, sessionId) {
  const jobs = ctx?.get?.('jobs')
  if (jobs === undefined || typeof jobs.list !== 'function') return []
  let list
  try {
    list = jobs.list(sessionId)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const rows = []
  for (const job of list) {
    if (String(job?.owner ?? '') !== String(sessionId)) continue
    if (job?.status !== 'running' && job?.status !== 'stopping') continue
    rows.push({
      type: 'job',
      id: String(job.id ?? ''),
      kind: String(job.kind ?? ''),
      label: String(job.label ?? ''),
      status: String(job.status),
      progress: typeof job.progress === 'string' ? job.progress : '',
      detail: typeof job.detail === 'string' ? job.detail : '',
    })
  }
  return rows
}

function liveMonitors(ctx, sessionId) {
  const monitors = ctx?.get?.('monitorRuntime')
  if (monitors === undefined || typeof monitors.list !== 'function') return []
  let list
  try {
    list = monitors.list(sessionId)
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  return list
    .filter(row => row !== undefined && row !== null && (row.status === undefined || row.status === 'running'))
    .map(row => ({
      type: 'monitor',
      id: String(row.id ?? row.monitorId ?? ''),
      kind: 'monitor',
      label: String(row.label ?? row.source?.label ?? row.id ?? ''),
      status: String(row.status ?? 'running'),
      progress: typeof row.progress === 'string' ? row.progress : '',
      detail: typeof row.detail === 'string' ? row.detail : '',
    }))
}

function runningSubagents(ctx, agent, sessionId) {
  const agents = ctx?.get?.('agents')
  if (agents === undefined || typeof agents.list !== 'function') return []
  let list
  try {
    list = agents.list()
  } catch {
    return []
  }
  if (!Array.isArray(list)) return []
  const rows = []
  for (const candidate of list) {
    if (candidate === agent || candidate?.status !== 'running') continue
    if (!isSubagentDescendant(ctx, candidate, sessionId)) continue
    rows.push({
      type: 'subagent',
      id: String(candidate.id ?? ''),
      kind: 'subagent',
      label: String(candidate.session?.header?.title ?? candidate.id ?? ''),
      status: 'running',
      progress: '',
      detail: '',
    })
  }
  return rows
}

function pendingUserQuestions(ctx, session) {
  const projections = ctx?.get?.('sessionProjections')
  if (projections === undefined || typeof projections.getProjections !== 'function') return false
  try {
    const snapshot = projections.getProjections(session, ['userQuestions'])
    const view = snapshot?.values?.userQuestions
    const active = Array.isArray(view?.active)
      ? view.active
      : Array.isArray(view?.questions?.active)
        ? view.questions.active
        : []
    return active.length > 0
  } catch {
    // A missing or failed projection must not wedge the goal check forever.
    return false
  }
}

function pendingApprovals(session) {
  let events
  try {
    events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
  } catch {
    return false
  }
  if (!Array.isArray(events)) return false
  const pending = new Set()
  for (const event of events) {
    if (event?.type === 'approval/asked') {
      const id = event.data?.id
      if (id !== undefined && id !== null && String(id).length > 0) pending.add(String(id))
    } else if (APPROVAL_DONE_TYPES.has(event?.type)) {
      const id = event.data?.id
      if (id !== undefined && id !== null) pending.delete(String(id))
    }
  }
  return pending.size > 0
}

/**
 * Inspect one live agent/session for true coldness.
 * @returns {{
 *   cold: boolean,
 *   agentIdle: boolean,
 *   inboxPending: boolean,
 *   waitingUser: boolean,
 *   backgroundTasks: Array<{type:string,id:string,kind:string,label:string,status:string,progress:string,detail:string}>,
 *   reasons: string[]
 * }}
 */
export function inspectColdState(ctx, agent, session) {
  const sessionId = String(session.id)
  const reasons = []
  const agents = ctx?.get?.('agents')
  const live = agents?.get?.(agent?.id) === agent
  if (!live) reasons.push('agent-not-live')
  const agentIdle = agent?.status === 'idle'
  if (!agentIdle) reasons.push('agent-running')
  const inboxBusy = inboxPending(agent)
  if (inboxBusy) reasons.push('inbox-pending')

  const jobs = liveOwnedJobs(ctx, sessionId)
  if (jobs.length > 0) reasons.push('jobs-active')
  const monitors = liveMonitors(ctx, sessionId)
  if (monitors.length > 0) reasons.push('monitors-active')
  const subagents = runningSubagents(ctx, agent, sessionId)
  if (subagents.length > 0) reasons.push('subagents-active')

  const questionsPending = pendingUserQuestions(ctx, session)
  const approvalsPending = pendingApprovals(session)
  const waitingUser = questionsPending || approvalsPending
  if (questionsPending) reasons.push('user-questions-active')
  if (approvalsPending) reasons.push('approval-active')

  const backgroundTasks = [...jobs, ...monitors, ...subagents]
  return {
    cold: reasons.length === 0,
    agentIdle,
    inboxPending: inboxBusy,
    waitingUser,
    backgroundTasks,
    reasons,
  }
}
