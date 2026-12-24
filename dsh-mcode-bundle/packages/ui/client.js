/**
 * dsh-plugin-ui - maximinke browser half.
 *
 * Hand-written lazy CommonJS bundle loaded by dsh Web through the external
 * client seam. Renders the maximinke panel (workspaces and built-in Bunny,
 * items, tasks, waiting, deliverables), the centralized "代办" panel for
 * minimal current consent requests and model ask_user_question questions,
 * right-sidebar tabs (brief/task/deliverables/
 * waiting desk), session row decorations (Chinese, no letter codes), Turn Tail
 * summary, task context labels and slash-command selectors. Every contribution
 * is disposed on unload; no polling (SSE/fetch/events only).
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-ui',
  factory: function (require) {
    var React = require('react')
    var primitives = require('@deepseek-ai/dsh-client-ui-primitives/client')
    var Button = primitives.Button
    var Tag = primitives.Tag
    var Tooltip = primitives.Tooltip
    var Checkbox = primitives.Checkbox
    var Input = primitives.Input
    var InlineEditor = primitives.InlineEditor
    var IconAgentPresetOutlineMedium = primitives.IconAgentPresetOutlineMedium
    var IconChecklistOutlineMedium = primitives.IconChecklistOutlineMedium
    var IconWorkspaceTreeOutlineMedium = primitives.IconWorkspaceTreeOutlineMedium
    var IconSparkleMedium = primitives.IconSparkleMedium
    var IconChevronRightOutlineRegular = primitives.IconChevronRightOutlineRegular
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useMemo = React.useMemo
    var useRef = React.useRef

    var NAME = 'dsh-plugin-ui'
    var PANEL_ID = 'ui-maximinke'
    var DECISIONS_PANEL_ID = 'ui-needs-you'
    var BRIEF_TAB_ID = NAME + '/brief'
    var BRIEF_TAB_KIND = 'uiBrief'
    var TASK_TAB_ID = NAME + '/task'
    var TASK_TAB_KIND = 'uiTask'
    var LIBRARY_TAB_ID = NAME + '/library'
    var LIBRARY_TAB_KIND = 'uiLibrary'
    var WAITS_TAB_ID = NAME + '/waits'
    var WAITS_TAB_KIND = 'uiWaits'
    var PROJECTION_KEY = 'ui'
    var INFO_PATH = '/plugins/dsh-plugin-ui/info'
    var LIBRARY_PATH = '/api/dsh-ui/library'
    var PROJECTS_PATH = '/api/dsh-ui/projects'
    var PROJECT_SYNC_PATH = '/api/dsh-ui/projects/sync'
    var PROJECT_ACTION_PATH = '/api/dsh-ui/projects/action'
    var PROJECT_WORKSPACE_TARGET = 'workspace'
    var PROJECT_BUNNY_PRESET = 'bunny'
    var CLEAR_COMMAND_NAME = 'clear'
    var RUNTIME_PATH = '/api/dsh-ui/runtime'
    var RUNTIME_STREAM_PATH = '/api/dsh-ui/runtime-stream'
    var TASK_REPLY_PATH = '/api/dsh-ui/task-reply'
    var TASK_STOP_PATH = '/api/dsh-ui/task-stop'
    var CONSENT_LIST_PATH = '/api/dsh-ui/decisions'
    var CONSENT_STREAM_PATH = '/api/dsh-ui/decisions/stream'
    var CONSENT_ANSWER_PATH = '/api/dsh-ui/decisions/answer'
    var inject = ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'sidebarRight', 'sidebarRightTabs', 'contextMenus', 'commandUi', 'remote', 'remote:commands', 'layout']
    var NEEDS_YOU = ['waiting_approval', 'waiting_answer', 'blocked']
    var WAITING = ['queued', 'running', 'review']

    var STATUS_LABELS = {
      queued: '排队中',
      running: '进行中',
      waiting_approval: '等你确认',
      waiting_answer: '等你回答',
      blocked: '受阻',
      done: '已完成',
      failed: '失败',
      cancelled: '已取消',
      stopped: '已停止',
      review: '核对中',
      open: '进行中',
      active: '进行中',
      closed: '已结束',
      pending: '待回答',
    }
    var WAIT_KIND_LABELS = {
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
    }
    var WAIT_OUTCOME_LABELS = {
      timeout: '已超时',
      interrupted: '已中断（你已介入）',
      'job-settled': '后台任务已结束',
      'inbox': '已收到任务消息',
      'agent-idle': '任务会话已空闲',
      approval: '确认已完成',
      question: '回答已完成',
      monitor: '收到后台任务消息',
      error: '已拒绝或出错',
      settled: '已完成',
      cancelled: '已取消',
    }
    var WAIT_ERROR_LABELS = {
      WAIT_SELF: '已拒绝：不能等待自己',
      WAIT_CYCLE: '已拒绝：等待关系成环会造成死锁',
      WAIT_ABORTED: '已中止',
      WAIT_CANCELLED: '已取消',
      WAIT_INVALID: '已拒绝：等待参数无效',
      WAIT_TARGET_UNAVAILABLE: '已拒绝：等待对象不可用',
      CAPABILITY_UNAVAILABLE: '所需功能未启用',
    }
    var TASK_WAIT_TYPE_LABELS = {
      'agent-idle': '任务会话空闲',
      job: '后台任务结束',
      inbox: '任务消息',
      queue: '任务排队',
      review: '核对等待',
    }
    var STATUS_TONES = {
      waiting_approval: 'warn',
      waiting_answer: 'warn',
      blocked: 'warn',
      failed: 'error',
      stopped: 'muted',
      cancelled: 'muted',
      done: 'muted',
      review: 'info',
      running: 'info',
      queued: 'info',
    }

    var STYLE = [
      '.dsh-ui-panel{box-sizing:border-box;height:100%;overflow:auto;padding:18px 22px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);}',
      '.dsh-ui-panel *{box-sizing:border-box;}',
      '.dsh-ui-panel-inner{max-width:940px;margin:0 auto;}',
      '.dsh-ui-header{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;}',
      '.dsh-ui-title{font-size:17px;font-weight:650;margin:0 0 2px;}',
      '.dsh-ui-subtitle{font-size:12px;color:var(--dsw-alias-label-tertiary);margin:0;line-height:1.5;}',
      '.dsh-ui-summary{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:10px;}',

      '.dsh-ui-section{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:12px 14px;margin-top:12px;background:var(--dsw-alias-bg-layer-1);min-width:0;}',
      '.dsh-ui-section-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px;}',
      '.dsh-ui-section-title{font-size:13px;font-weight:650;margin:0;}',
      '.dsh-ui-section-hint{font-size:11px;color:var(--dsw-alias-label-tertiary);}',

      '.dsh-ui-row{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1);flex-wrap:wrap;}',
      '.dsh-ui-row:first-of-type{border-top:0;}',
      '.dsh-ui-row-main{min-width:180px;flex:1 1 260px;}',
      '.dsh-ui-row-title{font-weight:600;word-break:break-word;display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.dsh-ui-row-sub{font-size:11px;color:var(--dsw-alias-label-secondary);word-break:break-word;margin-top:2px;white-space:pre-line;}',
      '.dsh-ui-row-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);word-break:break-word;margin-top:2px;}',
      '.dsh-ui-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center;}',
      '.dsh-ui-meta-line{display:flex;flex-wrap:wrap;align-items:center;gap:2px 10px;}',
      '.dsh-ui-row-tag-wrap{display:inline-flex;align-items:center;line-height:1;}',
      '.dsh-ui-muted{color:var(--dsw-alias-label-tertiary);font-size:12px;}',
      '.dsh-ui-pre{white-space:pre-wrap;word-break:break-word;margin:6px 0 0;padding:10px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);font-family:inherit;font-size:12px;color:var(--dsw-alias-label-primary);}',
      '.dsh-ui-alert{border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px;padding:10px 12px;margin-top:12px;color:var(--dsw-alias-state-error-primary);background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-notice{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:8px 12px;margin-top:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-status{margin-top:12px;color:var(--dsw-alias-label-tertiary);font-size:12px;}',
      '.dsh-ui-empty{border:1px dashed var(--dsw-alias-border-l1);border-radius:10px;padding:18px 16px;margin-top:14px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-kv{display:grid;grid-template-columns:minmax(84px,130px) minmax(0,1fr);gap:4px 10px;margin:8px 0 0;font-size:12px;}',
      '.dsh-ui-kv dt{color:var(--dsw-alias-label-tertiary);}',
      '.dsh-ui-kv dd{margin:0;word-break:break-word;color:var(--dsw-alias-label-primary);}',
      '.dsh-ui-pagination{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:12px;font-size:12px;color:var(--dsw-alias-label-secondary);}',
      '.dsh-ui-tab-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;}',
      '.dsh-ui-row-hover{display:flex;flex-direction:column;gap:2px;font-size:11px;color:var(--dsw-alias-label-secondary);max-width:260px;}',
      '.dsh-ui-list{margin:6px 0 0;padding-left:18px;font-size:12px;color:var(--dsw-alias-label-primary);}',
      '.dsh-ui-turn-tail{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-turn-tail-list{display:flex;flex-direction:column;gap:4px;flex-basis:100%;margin-top:4px;}',
      '.dsh-ui-turn-tail-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-secondary);}',
      '.dsh-ui-turn-tail-group{display:flex;flex-direction:column;gap:3px;min-width:0;}',
      '.dsh-ui-turn-tail-group-title{font-size:11px;font-weight:650;color:var(--dsw-alias-label-secondary);}',
      '.dsh-ui-footer-note{font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:8px;}',
      '.dsh-ui-textarea:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px;}',
      '.dsh-ui-textarea{box-sizing:border-box;width:100%;min-height:72px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:12px;font-family:inherit;resize:vertical;}',
      '.dsh-ui-field{display:flex;flex-direction:column;gap:4px;font-size:12px;color:var(--dsw-alias-label-secondary);min-width:0;margin-top:10px;}',
      '.dsh-ui-context-tag{max-width:100%;}',
      '.dsh-ui-context-parts{display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px 8px;}',
      '.dsh-ui-visually-hidden{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;}',
      '.dsh-ui-table-wrap{margin-top:8px;overflow-x:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-table{width:100%;border-collapse:collapse;font-size:12px;}',
      '.dsh-ui-table th,.dsh-ui-table td{border-top:1px solid var(--dsw-alias-border-l1);padding:8px 10px;text-align:left;vertical-align:top;word-break:break-word;}',
      '.dsh-ui-table thead th{border-top:0;background:var(--dsw-alias-bg-layer-2);font-weight:650;white-space:nowrap;}',
      '.dsh-ui-choice{display:flex;flex-direction:column;gap:6px;min-width:150px;}',
      '.dsh-ui-reply-form{display:flex;flex-direction:column;gap:6px;margin-top:8px;min-width:0;}',
      '.dsh-ui-question-item{border-top:1px solid var(--dsw-alias-border-l1);padding:8px 0;}',
      '.dsh-ui-question-item:first-of-type{border-top:0;}',
      '.dsh-ui-question-form{display:flex;flex-direction:column;gap:10px;margin-top:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);min-width:0;}',
      '.dsh-ui-question-block{display:flex;flex-direction:column;gap:6px;min-width:0;}',
      '.dsh-ui-question-title{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary);}',

      '@media (max-width:720px){',
      '.dsh-ui-panel{padding:12px;}',
      '.dsh-ui-title{font-size:15px;}',
      '.dsh-ui-row-main{flex-basis:100%;}',
      '.dsh-ui-kv{grid-template-columns:minmax(72px,100px) minmax(0,1fr);}',
      '.dsh-ui-section{padding:10px 11px;}',
      '.dsh-ui-table th,.dsh-ui-table td{padding:6px 8px;}',
      '}',
      '@media (prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important;}}',
    ].join('')

    function mountStyle() {
      if (typeof document === 'undefined' || !document.head) return function () {}
      var style = document.getElementById('dsh-ui-style')
      var created = style === null
      if (style === null) {
        style = document.createElement('style')
        style.id = 'dsh-ui-style'
        document.head.appendChild(style)
      }
      style.textContent = STYLE
      return function () {
        if (created && style.parentNode) style.parentNode.removeChild(style)
      }
    }

    function isObj(value) {
      return typeof value === 'object' && value !== null && !Array.isArray(value)
    }

    function errorText(error) {
      return error && error.message ? String(error.message) : String(error)
    }

    function projectErrorText(error) {
      var code = error && error.code ? String(error.code) : ''
      if (code === 'UI_PROJECT_PRESET_MISSING') return '还没有可用的内置 Bunny 预设，请先启用 Bunny 预设。'
      if (code === 'UI_PROJECT_CAPABILITY_UNAVAILABLE') return '当前环境缺少工作区能力，暂时无法创建内置 Bunny。'
      if (code === 'UI_PROJECT_SESSION_CREATE_FAILED') return '创建内置 Bunny 会话失败，请稍后重试。'
      if (code === 'UI_PROJECT_PIN_FAILED') return '置顶内置 Bunny 会话失败，请稍后重试。'
      if (code === 'UI_PROJECT_NOT_FOUND' || code === 'UI_WORKSPACE_NOT_FOUND') return '没有找到对应的工作区或项目。'
      if (code === 'UI_PROJECT_SETTING_FORBIDDEN' || code === 'UI_PROJECT_INVALID') return '项目设置无法保存，请检查填写内容。'
      if (code === 'UI_CONSENT_INVALID_BODY') return '提交内容不完整，请重新选择。'
      if (code === 'UI_CONSENT_ANSWER_FAILED') return '提交失败，请稍后重试。'
      if (code === 'UI_LIBRARY_SOURCE_UNAVAILABLE') return '暂时没有交付物数据。'
      if (code === 'UI_LIBRARY_INDEX_FAILED') return '交付物索引读取失败，请稍后重试。'
      return '操作没有完成，请稍后重试。'
    }

    function requestJson(url, options) {
      var init = options || {}
      init.headers = Object.assign({ accept: 'application/json' }, init.headers || {})
      if (init.body !== undefined) {
        init.headers = Object.assign({ 'content-type': 'application/json' }, init.headers)
        init.body = JSON.stringify(init.body)
      }
      return fetch(url, init).then(function (response) {
        return response.text().then(function (text) {
          var body = null
          try { body = JSON.parse(text) } catch (parseError) { body = null }
          if (!response.ok || !body || body.ok !== true) {
            var err = new Error(body && body.error && body.error.message ? String(body.error.message) : 'HTTP ' + response.status)
            err.code = body && body.error && body.error.code ? String(body.error.code) : ''
            err.status = response.status
            err.body = body
            throw err
          }
          return body
        })
      })
    }

    function fetchJson(url) { return requestJson(url, { method: 'GET' }) }
    function postJson(url, payload) { return requestJson(url, { method: 'POST', body: payload }) }

    function createSource(initial) {
      var value = initial
      var listeners = {}
      var seq = 0
      return {
        getSnapshot: function () { return value },
        subscribe: function (listener) {
          seq += 1
          var key = 's' + seq
          listeners[key] = listener
          return function () { delete listeners[key] }
        },
        set: function (next) {
          if (Object.is(next, value)) return
          value = next
          var keys = Object.keys(listeners)
          for (var i = 0; i < keys.length; i += 1) {
            try { listeners[keys[i]]() } catch (error) { /* subscriber failure is contained */ }
          }
        },
      }
    }

    function normProjectSnapshot(body, existing) {
      var src = isObj(body) ? body : {}
      var projects = Array.isArray(src.projects) ? src.projects : []
      var byId = isObj(src.byId) ? src.byId : {}
      var bySessionId = isObj(src.bySessionId) ? src.bySessionId : {}
      var itemLinks = Array.isArray(src.itemLinks) ? src.itemLinks : []
      return {
        phase: 'ready',
        loaded: true,
        error: '',
        projects: projects,
        byId: byId,
        bySessionId: bySessionId,
        itemLinks: itemLinks,
        native: isObj(src.native) ? src.native : (existing && existing.native ? existing.native : null),
        updatedAt: Number(src.updatedAt || 0),
        loadError: typeof src.loadError === 'string' ? src.loadError : '',
      }
    }
    function emptyProjectSnapshot() {
      return { phase: 'loading', loaded: false, error: '', projects: [], byId: {}, bySessionId: {}, itemLinks: [], native: null, updatedAt: 0, loadError: '' }
    }
    function projectForSession(snapshot, sessionId) {
      if (!isObj(snapshot) || !isObj(snapshot.bySessionId)) return null
      var record = snapshot.bySessionId[String(sessionId || '')]
      return isObj(record) ? record : null
    }
    function nativePinned(snapshot, sessionId) {
      var native = isObj(snapshot) && isObj(snapshot.native) ? snapshot.native : null
      if (!native || !Array.isArray(native.pinnedSessionIds)) return false
      return native.pinnedSessionIds.indexOf(String(sessionId || '')) >= 0
    }
    function nativeArchived(snapshot, sessionId) {
      var native = isObj(snapshot) && isObj(snapshot.native) ? snapshot.native : null
      if (!native || !Array.isArray(native.archivedSessionIds)) return false
      return native.archivedSessionIds.indexOf(String(sessionId || '')) >= 0
    }
    function projectStatusText(record, snapshot) {
      if (!isObj(record)) return '准备中'
      if (record.enabled === false) return '已停用'
      if (record.provisionError) return '待同步重试'
      if (!record.sessionId) return '准备创建'
      if (nativeArchived(snapshot, record.sessionId)) return '待重新建立'
      if (nativePinned(snapshot, record.sessionId)) return '已置顶'
      return '待置顶'
    }
    function itemLinksForProject(snapshot, workspaceId) {
      var links = snapshot && Array.isArray(snapshot.itemLinks) ? snapshot.itemLinks : []
      return links.filter(function (link) { return String(link.targetWorkspaceId || '') === String(workspaceId || '') })
    }
    function itemLinksForItem(snapshot, sourceSessionId, itemId) {
      var links = snapshot && Array.isArray(snapshot.itemLinks) ? snapshot.itemLinks : []
      return links.filter(function (link) {
        return String(link.itemId || '') === String(itemId || '') &&
          (String(link.sourceSessionId || '') === String(sourceSessionId || '') || String(sourceSessionId || '') === '')
      })
    }
    function hasContent(state) {
      if (!isObj(state)) return false
      if (state.revision > 0 || state.invalidRecords > 0) return true
      return (Array.isArray(state.itemOrder) && state.itemOrder.length > 0)
        || (Array.isArray(state.spaceOrder) && state.spaceOrder.length > 0)
        || (Array.isArray(state.assignmentOrder) && state.assignmentOrder.length > 0)
        || (Array.isArray(state.libraryOrder) && state.libraryOrder.length > 0)
        || (Array.isArray(state.noticeOrder) && state.noticeOrder.length > 0)
        || (Array.isArray(state.taskAskOrder) && state.taskAskOrder.length > 0)
        || (isObj(state.constraints) && Array.isArray(state.constraints.entries) && state.constraints.entries.length > 0)
    }
    function stateOfSession(list, sessionId) {
      var snap = list && list.projectionsBySession ? list.projectionsBySession[sessionId] : undefined
      if (!snap || !isObj(snap.values)) return undefined
      var value = snap.values[PROJECTION_KEY]
      return isObj(value) ? value : undefined
    }
    function collectSources(list) {
      var projections = list && list.projectionsBySession ? list.projectionsBySession : {}
      var ids = Array.isArray(list && list.ids) ? list.ids : []
      var byId = list && list.byId ? list.byId : {}
      var sources = []
      var errors = []
      var seen = {}
      function consider(id) {
        if (id === undefined || id === null) return
        var sid = String(id)
        if (seen[sid]) return
        seen[sid] = true
        var snap = projections[sid]
        if (!snap) return
        var snapError = snap.error
        if (snap.state === 'error' || snapError) {
          errors.push({ sessionId: sid, message: snapError && snapError.message ? String(snapError.message) : '数据读取失败' })
        }
        var value = isObj(snap.values) ? snap.values[PROJECTION_KEY] : undefined
        if (!isObj(value)) return
        if (value.version !== 1) {
          errors.push({ sessionId: sid, message: '数据结构版本不匹配' })
          return
        }
        if (!hasContent(value)) return
        var row = byId[sid]
        var title = row && (row.displayTitle || row.title || row.cwd) ? String(row.displayTitle || row.title || row.cwd) : sid
        sources.push({ sessionId: sid, state: value, title: title, cwd: row && row.cwd ? String(row.cwd) : '', summary: row || null })
      }
      for (var i = 0; i < ids.length; i += 1) consider(ids[i])
      var keys = Object.keys(projections)
      for (var k = 0; k < keys.length; k += 1) consider(keys[k])
      return { sources: sources, errors: errors }
    }
    function sessionTitleOf(list, sessionId, fallback) {
      var row = list && list.byId ? list.byId[sessionId] : undefined
      if (row && (row.displayTitle || row.title)) return String(row.displayTitle || row.title)
      if (row && row.cwd) return String(row.cwd)
      if (fallback) return String(fallback)
      return '会话'
    }
    function queuesOf(state) {
      var waiting = []
      var needsYou = []
      var other = []
      var order = Array.isArray(state && state.assignmentOrder) ? state.assignmentOrder : []
      for (var i = 0; i < order.length; i += 1) {
        var assignment = state.assignments ? state.assignments[order[i]] : undefined
        if (!isObj(assignment)) continue
        if (NEEDS_YOU.indexOf(assignment.status) >= 0) needsYou.push(assignment)
        else if (WAITING.indexOf(assignment.status) >= 0) waiting.push(assignment)
        else other.push(assignment)
      }
      var pendingAsks = []
      var askOrder = Array.isArray(state && state.taskAskOrder) ? state.taskAskOrder : []
      for (var j = 0; j < askOrder.length; j += 1) {
        var ask = state.taskAsks ? state.taskAsks[askOrder[j]] : undefined
        if (isObj(ask) && ask.status === 'pending') pendingAsks.push(ask)
      }
      var needsIds = {}
      for (var n = 0; n < needsYou.length; n += 1) needsIds[needsYou[n].assignmentId] = true
      for (var p = 0; p < pendingAsks.length; p += 1) {
        var related = state.assignments ? state.assignments[pendingAsks[p].assignmentId] : undefined
        if (!isObj(related) || NEEDS_YOU.indexOf(related.status) < 0) needsIds['ask:' + pendingAsks[p].askId] = true
      }
      var running = waiting.filter(function (assignment) { return assignment.status === 'running' })
      var holding = waiting.filter(function (assignment) { return assignment.status !== 'running' })
      return { waiting: waiting, running: running, holding: holding, needsYou: needsYou, other: other, pendingAsks: pendingAsks, needsYouCount: Object.keys(needsIds).length }
    }
    function libraryCountsOf(state) {
      var deliverable = 0
      var evidence = 0
      var order = Array.isArray(state && state.libraryOrder) ? state.libraryOrder : []
      for (var i = 0; i < order.length; i += 1) {
        var entry = state.library ? state.library[order[i]] : undefined
        if (!isObj(entry)) continue
        if (entry.role === 'deliverable') deliverable += 1
        else if (entry.role === 'evidence') evidence += 1
      }
      return { deliverable: deliverable, evidence: evidence, total: deliverable + evidence }
    }
    function countsOf(state) {
      if (!isObj(state)) return { spaces: 0, items: 0, tasks: 0, waiting: 0, running: 0, needsYou: 0, library: 0, deliverables: 0, evidence: 0, invalidRecords: 0 }
      var queues = queuesOf(state)
      var lib = libraryCountsOf(state)
      return {
        spaces: Array.isArray(state.spaceOrder) ? state.spaceOrder.length : 0,
        items: Array.isArray(state.itemOrder) ? state.itemOrder.length : 0,
        tasks: Array.isArray(state.assignmentOrder) ? state.assignmentOrder.length : 0,
        waiting: queues.waiting.length,
        running: queues.running.length,
        needsYou: queues.needsYouCount,
        library: lib.total,
        deliverables: lib.deliverable,
        evidence: lib.evidence,
        invalidRecords: Number.isSafeInteger(state.invalidRecords) ? state.invalidRecords : 0,
      }
    }
    function waitEntriesOf(state) {
      if (!isObj(state) || !Array.isArray(state.waitCallOrder)) return []
      var map = isObj(state.waitCalls) ? state.waitCalls : {}
      var rows = []
      for (var i = 0; i < state.waitCallOrder.length; i += 1) {
        var entry = map[state.waitCallOrder[i]]
        if (isObj(entry)) rows.push(entry)
      }
      return rows
    }
    function collectWaitEntries(list) {
      var projections = list && list.projectionsBySession ? list.projectionsBySession : {}
      var ids = Array.isArray(list && list.ids) ? list.ids : []
      var byId = list && list.byId ? list.byId : {}
      var entries = []
      var seen = {}
      function consider(id) {
        if (id === undefined || id === null) return
        var sid = String(id)
        if (seen[sid]) return
        seen[sid] = true
        var snap = projections[sid]
        if (!snap || !isObj(snap.values)) return
        var state = snap.values[PROJECTION_KEY]
        if (!isObj(state)) return
        var row = byId[sid]
        var title = row && (row.displayTitle || row.title || row.cwd) ? String(row.displayTitle || row.title || row.cwd) : sid
        var waitRows = waitEntriesOf(state)
        for (var i = 0; i < waitRows.length; i += 1) {
          var copy = {}
          for (var key in waitRows[i]) copy[key] = waitRows[i][key]
          copy.sourceSessionId = sid
          copy.sourceTitle = title
          entries.push(copy)
        }
      }
      for (var j = 0; j < ids.length; j += 1) consider(ids[j])
      var keys = Object.keys(projections)
      for (var k = 0; k < keys.length; k += 1) consider(keys[k])
      return entries
    }
    function branchText(path) {
      if (typeof path !== 'string' || path === '') return ''
      var clean = path.replace(/[\\/]+$/, '')
      var parts = clean.split(/[\\/]/)
      return parts[parts.length - 1] || clean
    }
    function formatTime(ts) {
      var n = Number(ts)
      if (!Number.isFinite(n) || n <= 0) return '未记录时间'
      try { return new Date(n).toLocaleString('zh-CN', { hour12: false }) } catch (error) { return String(n) }
    }
    function resolveWorkspaceTitle(workspaces, workspaceId, workspacePath) {
      var list = Array.isArray(workspaces) ? workspaces : []
      var id = String(workspaceId || '')
      for (var i = 0; i < list.length; i += 1) {
        var item = list[i]
        if (!isObj(item)) continue
        if (id !== '' && String(item.workspaceId || item.id || '') === id) return String(item.title || item.id || '工作区')
      }
      for (var j = 0; j < list.length; j += 1) {
        var candidate = list[j]
        if (isObj(candidate) && workspacePath && String(candidate.path || candidate.mainDirectory || candidate.defaultPath || '') === String(workspacePath)) return String(candidate.title || '工作区')
      }
      return branchText(workspacePath) || (id ? '工作区' : '未关联工作区')
    }
    function displayWorkspace(workspaces, workspaceId, workspacePath) {
      return resolveWorkspaceTitle(workspaces, workspaceId, workspacePath)
    }
    function statusLabel(status) { return STATUS_LABELS[status] || (status ? String(status) : '未知') }
    function statusTone(status) { return STATUS_TONES[status] || 'default' }
    function roleLabel(role) {
      if (role === 'deliverable') return '交付物'
      if (role === 'evidence') return '证据'
      return role ? String(role) : '文件'
    }
    function waitKindLabelOf(kind) { return WAIT_KIND_LABELS[kind] || '其他等待' }
    function waitOutcomeBucketOf(entry) {
      if (!isObj(entry)) return 'unknown'
      if (entry.state === 'waiting') return 'waiting'
      if (typeof entry.errorCode === 'string' && entry.errorCode !== '') return entry.errorCode === 'WAIT_CANCELLED' ? 'cancelled' : 'rejected'
      var status = String(entry.status || entry.outcome || '')
      if (status === 'timeout') return 'timeout'
      if (status === 'interrupted') return 'interrupted'
      if (status === 'error') return 'rejected'
      return 'settled'
    }
    function waitOutcomeLabelOf(entry) {
      if (!isObj(entry) || entry.state === 'waiting') return '等待中'
      if (typeof entry.errorCode === 'string' && entry.errorCode !== '' && WAIT_ERROR_LABELS[entry.errorCode]) return WAIT_ERROR_LABELS[entry.errorCode]
      var bucket = waitOutcomeBucketOf(entry)
      if (bucket === 'cancelled') return '已取消'
      if (entry.status && WAIT_OUTCOME_LABELS[entry.status]) return WAIT_OUTCOME_LABELS[entry.status]
      if (entry.outcome && WAIT_OUTCOME_LABELS[entry.outcome]) return WAIT_OUTCOME_LABELS[entry.outcome]
      return WAIT_OUTCOME_LABELS[bucket] || '已完成'
    }
    function describeActiveWaitOf(entry) {
      var lines = ['等待中：' + waitKindLabelOf(entry.kind)]
      if (entry.target) lines.push('对象：' + String(entry.target))
      if (entry.deadlineAt) lines.push('截止：' + formatTime(entry.deadlineAt))
      if (entry.reason) lines.push('原因：' + String(entry.reason))
      return lines.join('\n')
    }
    function describeSettledWaitOf(entry) {
      var lines = [waitOutcomeLabelOf(entry)]
      if (entry.target) lines.push('对象：' + String(entry.target))
      if (entry.detail) lines.push('说明：' + String(entry.detail).slice(0, 200))
      if (entry.reason) lines.push('原因：' + String(entry.reason))
      return lines.join('\n')
    }
    function taskWaitTypeOf(assignment) {
      if (!isObj(assignment)) return null
      if (WAITING.indexOf(assignment.status) < 0) return null
      if (assignment.pendingInput) return 'inbox'
      if (assignment.jobId) return 'job'
      if (assignment.sessionId) return 'agent-idle'
      if (assignment.status === 'queued') return 'queue'
      if (assignment.status === 'review') return 'review'
      return null
    }
    function taskWaitMetaOf(assignment) {
      var type = taskWaitTypeOf(assignment)
      if (!type) return null
      var target = type === 'job' ? String(assignment.jobId || '') : type === 'inbox' ? String(assignment.pendingInput || '') : String(assignment.title || '任务会话')
      var waitLines = ['等待中：' + (TASK_WAIT_TYPE_LABELS[type] || '等待中')]
      if (target) waitLines.push('对象：' + target)
      waitLines.push('截止：任务完成或取消')
      return { type: type, label: TASK_WAIT_TYPE_LABELS[type] || '等待中', target: target, text: waitLines.join('\n') }
    }
    function groupWaitRows(rows) {
      var order = ['agent-idle', 'job', 'inbox', 'monitor', 'monitor-job', 'queue', 'review', 'approval', 'question', 'unknown']
      var buckets = {}
      var extras = []
      for (var i = 0; i < rows.length; i += 1) {
        var kind = typeof rows[i].kind === 'string' && rows[i].kind !== '' ? rows[i].kind : 'unknown'
        if (!buckets[kind]) buckets[kind] = []
        buckets[kind].push(rows[i])
        if (order.indexOf(kind) < 0) extras.push(kind)
      }
      var groups = []
      for (var o = 0; o < order.length; o += 1) {
        if (buckets[order[o]]) groups.push({ kind: order[o], label: waitKindLabelOf(order[o]), rows: buckets[order[o]] })
      }
      for (var e = 0; e < extras.length; e += 1) {
        groups.push({ kind: extras[e], label: waitKindLabelOf(extras[e]), rows: buckets[extras[e]] })
      }
      return groups
    }
    function buildWaitModel(list, runtime) {
      var entries = collectWaitEntries(list)
      var activeEntries = entries.filter(function (entry) { return entry.state === 'waiting' })
      var settledEntries = entries.filter(function (entry) { return entry.state !== 'waiting' })
      var useRuntime = runtime && isObj(runtime.capabilities) && runtime.capabilities.wait === true && (Array.isArray(runtime.waits) || Array.isArray(runtime.recentWaits))
      if (useRuntime) {
        activeEntries = []
        var runtimeWaits = Array.isArray(runtime.waits) ? runtime.waits : []
        for (var i = 0; i < runtimeWaits.length; i += 1) {
          var wait = runtimeWaits[i]
          if (!isObj(wait)) continue
          activeEntries.push({
            kind: String(wait.kind || 'unknown'),
            target: String(wait.target || ''),
            reason: String(wait.reason || ''),
            timeoutMs: Number(wait.timeoutMs || 0),
            startedAt: Number(wait.startedAt || 0),
            deadlineAt: Number(wait.deadlineAt || 0),
            state: 'waiting',
            sourceSessionId: String(wait.waiterId || ''),
            sourceTitle: sessionTitleOf(list, wait.waiterId, wait.waiterId),
          })
        }
        settledEntries = []
        var recent = Array.isArray(runtime.recentWaits) ? runtime.recentWaits : []
        for (var r = 0; r < recent.length; r += 1) {
          var item = recent[r]
          if (!isObj(item)) continue
          settledEntries.push({
            kind: String(item.kind || 'unknown'),
            target: String(item.target || ''),
            reason: String(item.reason || ''),
            timeoutMs: Number(item.timeoutMs || 0),
            startedAt: Number(item.startedAt || 0),
            endedAt: Number(item.endedAt || 0),
            state: 'settled',
            status: String(item.status || item.outcome || 'settled'),
            outcome: String(item.outcome || item.status || 'settled'),
            detail: String(item.detail || ''),
            errorCode: item.errorCode || null,
            sourceSessionId: String(item.sourceSessionId || ''),
            sourceTitle: sessionTitleOf(list, item.sourceSessionId, item.sourceSessionId),
          })
        }
      }
      var monitors = runtime && Array.isArray(runtime.monitors) ? runtime.monitors.filter(isObj) : []
      return { active: activeEntries, settled: settledEntries, activeGroups: groupWaitRows(activeEntries), monitors: monitors, counts: { active: activeEntries.length, settled: settledEntries.length, monitors: monitors.length, totalWait: activeEntries.length } }
    }
    function waitBadgeInfoOf(state, waitingTasks) {
      var entries = isObj(state) ? waitEntriesOf(state) : []
      var active = entries.filter(function (entry) { return entry.state === 'waiting' }).length
      var tasks = Number.isFinite(waitingTasks) ? waitingTasks : 0
      return { activeWaitCalls: active, active: active, waitingTasks: tasks, totalWait: active + tasks }
    }
    function encodePath(path) { return String(path || '').split('/').map(function (seg) { return encodeURIComponent(seg) }).join('/') }
    function sessionFileAddress(sessionId, path) {
      return 'dsh-resource://file/session/' + encodeURIComponent(String(sessionId)) + encodePath(String(path))
    }
    function fileAddressFor(sessionId, cwd, path) {
      if (!path) return ''
      var raw = String(path)
      if (raw.indexOf('/') === 0) return sessionFileAddress(sessionId, raw)
      if (cwd && String(cwd).indexOf('/') === 0) return sessionFileAddress(sessionId, String(cwd).replace(/\/+$/, '') + '/' + raw)
      return sessionFileAddress(sessionId, raw)
    }
    function canonicalSubagentChatAddress(address) {
      if (!isObj(address)) return null
      var child = typeof address.childSessionId === 'string' ? address.childSessionId : ''
      var parent = typeof address.parentSessionId === 'string' ? address.parentSessionId : ''
      var mode = typeof address.mode === 'string' ? address.mode : ''
      if (child === '' || parent === '' || (mode !== 'one-shot' && mode !== 'continuable' && mode !== 'unknown')) return null
      return 'dsh-resource://subagentchat/session/' + encodeURIComponent(child) + '?parent=' + encodeURIComponent(parent) + '&mode=' + encodeURIComponent(mode)
    }
    function makeOptionId(kind, first, second) { return String(kind) + ':' + String(first || '') + ':' + String(second || '') }
    function parseOptionId(value) {
      var parts = String(value || '').split(':')
      if (parts.length < 3) return null
      return { kind: parts[0], first: parts[1], second: parts.slice(2).join(':') }
    }
    function aggregateFromSources(sources, list, workspaces) {
      var items = []
      var spaces = []
      var tasks = []
      var allWaiting = []
      var allNeedsYou = []
      var allOther = []
      var pendingAsks = []
      var deliverables = []
      var invalidTotal = 0
      for (var s = 0; s < sources.length; s += 1) {
        var source = sources[s]
        var state = source.state
        invalidTotal += Number.isSafeInteger(state.invalidRecords) ? state.invalidRecords : 0
        var spaceOrder = Array.isArray(state.spaceOrder) ? state.spaceOrder : []
        var itemOrder = Array.isArray(state.itemOrder) ? state.itemOrder : []
        var assignmentOrder = Array.isArray(state.assignmentOrder) ? state.assignmentOrder : []
        var libraryOrder = Array.isArray(state.libraryOrder) ? state.libraryOrder : []
        var sourceSpaces = {}
        for (var a = 0; a < spaceOrder.length; a += 1) {
          var space = isObj(state.spaces) ? state.spaces[spaceOrder[a]] : undefined
          if (!isObj(space)) continue
          sourceSpaces[space.spaceId] = space
          spaces.push({ space: space, sourceSessionId: source.sessionId, sourceTitle: source.title, workspaceTitle: resolveWorkspaceTitle(workspaces, space.workspaceId, space.workspacePath) })
        }
        for (var b = 0; b < itemOrder.length; b += 1) {
          var item = isObj(state.items) ? state.items[itemOrder[b]] : undefined
          if (!isObj(item)) continue
          var itemSpace = sourceSpaces[item.spaceId]
          var itemContext = isObj(state.contexts) ? state.contexts[item.itemId] : undefined
          var itemTaskCount = 0
          for (var c = 0; c < assignmentOrder.length; c += 1) {
            var linkedTask = isObj(state.assignments) ? state.assignments[assignmentOrder[c]] : undefined
            if (isObj(linkedTask) && linkedTask.itemId === item.itemId) itemTaskCount += 1
          }
          var itemWorkspaceId = item.workspaceId || (itemSpace ? itemSpace.workspaceId : '')
          var itemWorkspacePath = item.workspacePath || (itemSpace ? itemSpace.workspacePath : '')
          items.push({
            item: item, sourceSessionId: source.sessionId, sourceTitle: source.title,
            spaceName: itemSpace && itemSpace.name ? itemSpace.name : item.spaceId, spaceId: item.spaceId,
            workspaceId: itemWorkspaceId, workspacePath: itemWorkspacePath,
            workspaceTitle: resolveWorkspaceTitle(workspaces, itemWorkspaceId, itemWorkspacePath),
            hasBrief: isObj(itemContext) && typeof itemContext.markdown === 'string' && itemContext.markdown.trim() !== '',
            briefRevision: isObj(itemContext) ? itemContext.revision : 0, taskCount: itemTaskCount,
          })
        }
        for (var d = 0; d < assignmentOrder.length; d += 1) {
          var assignment = isObj(state.assignments) ? state.assignments[assignmentOrder[d]] : undefined
          if (!isObj(assignment)) continue
          var taskItem = isObj(state.items) ? state.items[assignment.itemId] : undefined
          var taskSpace = taskItem ? sourceSpaces[taskItem.spaceId] : undefined
          var taskWorkspaceId = assignment.workspaceId || (taskItem ? taskItem.workspaceId : (taskSpace ? taskSpace.workspaceId : ''))
          var taskWorkspacePath = assignment.workspacePath || (taskItem ? taskItem.workspacePath : (taskSpace ? taskSpace.workspacePath : ''))
          var taskReport = assignment.lastReportId && isObj(state.reports) ? state.reports[assignment.lastReportId] : undefined
          var taskNotices = []
          if (Array.isArray(state.noticeOrder) && isObj(state.notices)) {
            for (var nn = 0; nn < state.noticeOrder.length; nn += 1) {
              var noticeRow = state.notices[state.noticeOrder[nn]]
              if (isObj(noticeRow) && noticeRow.taskId === assignment.assignmentId) taskNotices.push(noticeRow)
            }
          }
          var task = {
            assignment: assignment, sourceSessionId: source.sessionId, sourceTitle: source.title,
            itemTitle: taskItem && taskItem.title ? taskItem.title : '未命名事项',
            spaceName: taskSpace && taskSpace.name ? taskSpace.name : '',
            workspaceId: taskWorkspaceId, workspacePath: taskWorkspacePath,
            workspaceTitle: resolveWorkspaceTitle(workspaces, taskWorkspaceId, taskWorkspacePath),
            latestReport: isObj(taskReport) ? taskReport : null, notices: taskNotices,
          }
          tasks.push(task)
          if (NEEDS_YOU.indexOf(assignment.status) >= 0) allNeedsYou.push(task)
          else if (WAITING.indexOf(assignment.status) >= 0) allWaiting.push(task)
          else allOther.push(task)
        }
        var queues = queuesOf(state)
        for (var e = 0; e < queues.pendingAsks.length; e += 1) {
          var pendingAsk = queues.pendingAsks[e]
          var pendingTask = null
          for (var f = 0; f < tasks.length; f += 1) {
            if (tasks[f].sourceSessionId === source.sessionId && tasks[f].assignment.assignmentId === pendingAsk.assignmentId) { pendingTask = tasks[f]; break }
          }
          pendingAsks.push({ ask: pendingAsk, sourceSessionId: source.sessionId, sourceTitle: source.title, task: pendingTask })
        }
        for (var g = 0; g < libraryOrder.length; g += 1) {
          var raw = isObj(state.library) ? state.library[libraryOrder[g]] : undefined
          if (!isObj(raw)) continue
          var linked = raw.taskId && isObj(state.assignments) ? state.assignments[raw.taskId] : undefined
          var linkedItem = raw.itemId && isObj(state.items) ? state.items[raw.itemId] : undefined
          deliverables.push({
            entry: raw, sourceSessionId: source.sessionId, sourceTitle: source.title, sourceCwd: source.cwd || '',
            sourceTaskSessionId: isObj(linked) && linked.sessionId ? linked.sessionId : null,
            itemTitle: linkedItem && linkedItem.title ? linkedItem.title : '未关联事项',
            taskTitle: isObj(linked) && linked.title ? linked.title : '未关联任务',
            workspaceId: isObj(linked) ? linked.workspaceId : (linkedItem ? linkedItem.workspaceId : ''),
            workspacePath: (isObj(linked) && linked.workspacePath) || (linkedItem && linkedItem.workspacePath) || source.cwd || '',
            workspaceTitle: resolveWorkspaceTitle(workspaces, isObj(linked) ? linked.workspaceId : (linkedItem ? linkedItem.workspaceId : ''), (isObj(linked) && linked.workspacePath) || (linkedItem && linkedItem.workspacePath) || source.cwd || ''),
          })
        }
      }
      deliverables.sort(function (left, right) {
        var lr = left.entry.role === 'deliverable' ? 0 : 1
        var rr = right.entry.role === 'deliverable' ? 0 : 1
        if (lr !== rr) return lr - rr
        if (left.entry.createdAt !== right.entry.createdAt) return right.entry.createdAt - left.entry.createdAt
        return String(left.entry.deliverableId).localeCompare(String(right.entry.deliverableId))
      })
      return { items: items, spaces: spaces, tasks: tasks, allWaiting: allWaiting, allNeedsYou: allNeedsYou, allOther: allOther, pendingAsks: pendingAsks, deliverables: deliverables, invalidTotal: invalidTotal }
    }
    function buildProjectRows(spaces, items, tasks, workspaces) {
      var map = {}
      var rows = []
      function add(wid, path, spaceName, spaceId, spaceKey) {
        var key = wid ? 'w:' + wid : path ? 'p:' + path : 's:' + spaceKey
        var existing = map[key]
        if (!existing) {
          existing = { key: key, workspaceId: wid || '', workspacePath: path || '', title: resolveWorkspaceTitle(workspaces, wid, path) || spaceName || branchText(path) || '项目', spaceNames: [], spaceIds: [], sourceKeys: [], itemCount: 0, taskCount: 0, waitingCount: 0, needsYouCount: 0 }
          map[key] = existing
          rows.push(existing)
        }
        if (wid && !existing.workspaceId) existing.workspaceId = wid
        if (path && !existing.workspacePath) existing.workspacePath = path
        if (spaceName && existing.spaceNames.indexOf(spaceName) < 0) existing.spaceNames.push(spaceName)
        if (spaceId && existing.spaceIds.indexOf(spaceId) < 0) existing.spaceIds.push(spaceId)
        if (spaceKey && existing.sourceKeys.indexOf(spaceKey) < 0) existing.sourceKeys.push(spaceKey)
        return existing
      }
      for (var s = 0; s < spaces.length; s += 1) {
        var sp = spaces[s].space
        add(sp.workspaceId, sp.workspacePath, sp.name, sp.spaceId, spaces[s].sourceSessionId + ':' + sp.spaceId)
      }
      for (var i = 0; i < items.length; i += 1) {
        var it = items[i]
        if (it.workspaceId || it.workspacePath) add(it.workspaceId, it.workspacePath, it.spaceName, it.spaceId, it.sourceSessionId + ':' + it.spaceId)
      }
      function matches(workspaceId, workspacePath, spaceId, sourceSessionId) {
        if (workspaceId) { for (var a = 0; a < rows.length; a += 1) if (rows[a].workspaceId === workspaceId) return rows[a] }
        if (workspacePath) { for (var b = 0; b < rows.length; b += 1) if (rows[b].workspacePath === workspacePath) return rows[b] }
        return map['s:' + sourceSessionId + ':' + spaceId] || null
      }
      for (var x = 0; x < items.length; x += 1) {
        var rowItem = matches(items[x].workspaceId, items[x].workspacePath, items[x].spaceId, items[x].sourceSessionId)
        if (rowItem) rowItem.itemCount += 1
      }
      for (var t = 0; t < tasks.length; t += 1) {
        var task = tasks[t]
        var rowTask = matches(task.workspaceId, task.workspacePath, '', task.sourceSessionId)
        if (rowTask) {
          rowTask.taskCount += 1
          if (NEEDS_YOU.indexOf(task.assignment.status) >= 0) rowTask.needsYouCount += 1
          else if (WAITING.indexOf(task.assignment.status) >= 0) rowTask.waitingCount += 1
        }
      }
      return rows
    }

    function Section(props) {
      return h('section', { className: 'dsh-ui-section', 'data-dsh-ui': props.testid, role: 'region', 'aria-label': props.title },
        h('div', { className: 'dsh-ui-section-head' },
          h('h2', { className: 'dsh-ui-section-title' }, props.title),
          props.count !== undefined ? h(Tag, { tone: 'outline' }, String(props.count)) : null,
          props.hint ? h('span', { className: 'dsh-ui-section-hint' }, props.hint) : null),
        props.children)
    }
    function StatusBadge(props) {
      var tone = statusTone(props.status)
      var tagTone = tone === 'warn' ? 'warning' : tone === 'error' ? 'danger' : tone === 'info' ? 'info' : tone === 'muted' ? 'quiet' : 'outline'
      return h('span', { 'data-dsh-ui': props.testid || 'status-badge' }, h(Tag, { tone: tagTone }, statusLabel(props.status)))
    }
    function callAction(fn, setNotice) {
      try {
        var result = fn()
        if (result && typeof result.then === 'function') {
          return result.then(function (value) {
            if (setNotice && value && value.ok === false && value.message) setNotice(value.message)
            return value
          }, function (error) {
            var message = error && (error.code || error.status) ? projectErrorText(error) : (error && error.message ? error.message : '操作没有完成')
            if (setNotice) setNotice(message)
            return { ok: false, message: message }
          })
        }
        if (result && result.ok === false && result.message && setNotice) setNotice(result.message)
        return result
      } catch (error) {
        var message = error && (error.code || error.status) ? projectErrorText(error) : (error && error.message ? error.message : '操作没有完成')
        if (setNotice) setNotice(message)
        return { ok: false, message: message }
      }
    }
    function TaskReplyBox(props) {
      var textState = useState('')
      var text = textState[0]
      var setText = textState[1]
      var statusState = useState('')
      var statusText = statusState[0]
      var setStatusText = statusState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      function send() {
        var trimmed = text.trim()
        if (trimmed === '' || busy) return
        setBusy(true)
        setStatusText('正在发送补充说明…')
        postJson(TASK_REPLY_PATH, { sessionId: props.sourceSessionId || '', assignmentId: props.assignmentId, message: trimmed }).then(function () {
          setBusy(false); setText(''); setStatusText('已发送补充说明；任务会继续处理。')
          if (typeof props.onChanged === 'function') props.onChanged()
        }, function (error) {
          setBusy(false); setStatusText(projectErrorText(error))
        })
      }
      return h('div', { className: 'dsh-ui-reply-form', 'data-dsh-ui': 'task-reply-form', 'data-assignment-id': props.assignmentId },
        h('div', { className: 'dsh-ui-field' }, '补充说明或回复'),
        h('div', { 'data-dsh-ui': 'task-reply-input' }, h(InlineEditor, {
          value: text,
          label: '补充说明或回复任务：' + (props.title || ''),
          onChange: function (value) { setText(value) },
          onSave: send,
          onCancel: function () { setText('') },
        })),
        h('div', { className: 'dsh-ui-actions' },
          h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || text.trim() === '', onClick: send }, busy ? '正在发送…' : '发送补充'),
          statusText ? h('span', { className: 'dsh-ui-row-meta', role: 'status', 'aria-live': 'polite', 'data-dsh-ui': 'task-reply-status' }, statusText) : null))
    }
    function TaskStopButton(props) {
      var state = useState('')
      var text = state[0]
      var setText = state[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      function stop() {
        if (busy) return
        setBusy(true); setText('正在停止任务…')
        postJson(TASK_STOP_PATH, { sessionId: props.sourceSessionId || '', assignmentId: props.assignmentId, reason: '用户停止任务' }).then(function () {
          setBusy(false); setText('已请求停止任务。')
          if (typeof props.onStatus === 'function') props.onStatus('已请求停止任务。')
        }, function (error) {
          setBusy(false); setText(projectErrorText(error))
          if (typeof props.onStatus === 'function') props.onStatus(projectErrorText(error))
        })
      }
      return h('div', { 'data-dsh-ui': 'task-stop-control' },
        h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-dsh-ui': props.testid || 'task-stop-button', 'aria-label': '停止任务：' + (props.title || ''), disabled: busy, onClick: stop }, busy ? '正在停止…' : '停止任务'),
        text ? h('span', { className: 'dsh-ui-row-meta', role: 'status', 'aria-live': 'polite', 'data-dsh-ui': 'task-stop-status' }, text) : null)
    }
    function MaximinkeIcon(props) {
      var size = props && props.size ? props.size : 18
      return h(IconWorkspaceTreeOutlineMedium, { size: size })
    }
    function DecisionsIcon(props) {
      var size = props && props.size ? props.size : 18
      return h(IconChecklistOutlineMedium, { size: size })
    }
    function TaskActivityIcon(props) {
      var size = props && props.size ? props.size : 16
      return h(IconChecklistOutlineMedium, { size: size })
    }
    function AsyncActivityIcon(props) {
      var size = props && props.size ? props.size : 16
      return h(IconSparkleMedium, { size: size })
    }
    function sameTaskAsideTarget(left, right) {
      if (!left || !right) return left === right
      return left.sessionId === right.sessionId && left.label === right.label
    }
    function taskAsideTargetOf(state, itemId) {
      var raw = String(itemId || '')
      var assignmentId = raw.indexOf('task-') === 0 ? raw.slice(5) : raw
      if (assignmentId === '') return null
      var projections = state && isObj(state.projectionsBySession) ? state.projectionsBySession : {}
      var keys = Object.keys(projections)
      for (var k = 0; k < keys.length; k += 1) {
        var snap = projections[keys[k]]
        var values = snap && isObj(snap.values) ? snap.values : null
        var uiState = values && isObj(values[PROJECTION_KEY]) ? values[PROJECTION_KEY] : null
        var assignment = uiState && isObj(uiState.assignments) ? uiState.assignments[assignmentId] : null
        if (isObj(assignment) && typeof assignment.sessionId === 'string' && assignment.sessionId !== '') {
          return {
            sessionId: assignment.sessionId,
            label: typeof assignment.title === 'string' && assignment.title !== '' ? assignment.title : '任务会话',
          }
        }
      }
      return null
    }
    function TaskActivityRowActions(props) {
      var itemId = props && props.itemId ? String(props.itemId) : ''
      var target = null
      try {
        if (typeof props.useSessions === 'function') {
          target = props.useSessions(function (state) { return taskAsideTargetOf(state, itemId) }, sameTaskAsideTarget)
        } else {
          target = taskAsideTargetOf(sessionsSnapshotForActions(), itemId)
        }
      } catch (error) { target = null }
      if (!target) return null
      return h(Tooltip, { label: '在右侧打开任务会话', delayMs: 500, side: 'bottom', align: 'end', portal: true },
        h('button', { type: 'button', 'aria-label': '在右侧打开任务会话：' + target.label, 'data-dsh-ui': 'task-open-aside', onClick: function () {
          try {
            if (typeof props.openTaskAside === 'function') props.openTaskAside(target.sessionId)
            if (typeof props.dismissOverlay === 'function') props.dismissOverlay()
          } catch (error) { /* row action failure stays in the original panel */ }
        } }, h(IconChevronRightOutlineRegular, { size: 14 })))
    }
    var sessionsSnapshotProvider = null
    function sessionsSnapshotForActions() { return sessionsSnapshotProvider ? sessionsSnapshotProvider() : null }
    function wakeReasonText(reason) {
      if (typeof reason !== 'string' || reason === '') return '后台事件'
      return WAIT_KIND_LABELS[reason] || '后台事件'
    }
    function wakeOutcomeStatus(outcome) {
      if (outcome === 'degraded' || outcome === 'no-agent') return 'failed'
      if (outcome === 'backoff') return 'waiting'
      if (outcome === 'deduped') return 'inactive'
      return 'done'
    }
    function wakeOutcomeText(outcome) {
      if (outcome === 'followup') return '已唤醒'
      if (outcome === 'inject') return '已注入'
      if (outcome === 'steer') return '已插入'
      if (outcome === 'deduped') return '已去重'
      if (outcome === 'backoff') return '延后重试'
      if (outcome === 'degraded') return '降级通知'
      if (outcome === 'no-agent') return '未送达'
      return '已唤醒'
    }
    function rowDataOf(props) {
      var list = props.useSessions(function (state) { return state })
      var state = stateOfSession(list, props.sessionId)
      if (!isObj(state) || !hasContent(state)) return null
      var counts = countsOf(state)
      return { counts: counts, waitInfo: waitBadgeInfoOf(state, counts.waiting) }
    }
    function RowBadge(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      if (projectForSession(projectSnapshot, props.sessionId)) return null
      var data = rowDataOf(props)
      if (!data) return null
      var counts = data.counts
      var label = '事项 ' + counts.items + '，任务 ' + counts.tasks + '，进行中 ' + (counts.running || 0) + '，等你处理 ' + counts.needsYou + '，等待中 ' + Math.max(0, counts.waiting - (counts.running || 0)) + '，交付物 ' + counts.library
      return h(Tooltip, { label: label, side: 'bottom', portal: true },
        h('span', {
          className: 'dsh-ui-row-tag-wrap', role: 'img', 'aria-label': label, 'data-dsh-ui': 'row-badge',
          'data-dsh-running': String(counts.running || 0), 'data-dsh-needs-you': String(counts.needsYou), 'data-dsh-waiting': String(counts.waiting),
        }, h(Tag, { tone: counts.needsYou > 0 ? 'warning' : 'info' }, h(IconSparkleMedium, { size: 12 }))))
    }
    function RowTrailingBadge(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      if (projectForSession(projectSnapshot, props.sessionId)) return null
      var data = rowDataOf(props)
      if (!data) return null
      if (data.counts.needsYou > 0) {
        var needsLabel = '等你处理 ' + data.counts.needsYou
        return h(Tooltip, { label: needsLabel, side: 'bottom', portal: true },
          h('span', { className: 'dsh-ui-row-tag-wrap', role: 'img', 'aria-label': needsLabel, 'data-dsh-ui': 'row-badge-trailing' }, h(Tag, { tone: 'warning' }, needsLabel)))
      }
      if ((data.counts.running || 0) > 0) {
        var runningLabel = '进行中 ' + data.counts.running
        return h(Tooltip, { label: runningLabel, side: 'bottom', portal: true },
          h('span', { className: 'dsh-ui-row-tag-wrap', role: 'img', 'aria-label': runningLabel, 'data-dsh-ui': 'row-badge-trailing', 'data-dsh-running': String(data.counts.running) }, h(Tag, { tone: 'info' }, runningLabel)))
      }
      if (data.waitInfo.totalWait > 0) {
        var waitLabel = '等待中 ' + data.waitInfo.totalWait
        return h(Tooltip, { label: waitLabel, side: 'bottom', portal: true },
          h('span', { className: 'dsh-ui-row-tag-wrap', role: 'img', 'aria-label': waitLabel, 'data-dsh-ui': 'row-badge-trailing' }, h(Tag, { tone: 'info' }, waitLabel)))
      }
      return null
    }
    function RowHover(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      if (projectForSession(projectSnapshot, props.sessionId)) return null
      var list = props.useSessions(function (state) { return state })
      var value = stateOfSession(list, props.sessionId)
      if (!isObj(value) || !hasContent(value)) return null
      var counts = countsOf(value)
      var waitInfo = waitBadgeInfoOf(value, counts.waiting)
      return h('div', { className: 'dsh-ui-row-hover', 'data-dsh-ui': 'row-hover' },
        h('span', { className: 'dsh-ui-meta-line' },
          h('span', null, '事项 ' + counts.items),
          h('span', null, '任务 ' + counts.tasks),
          h('span', null, '进行中 ' + (counts.running || 0)),
          h('span', null, '等你处理 ' + counts.needsYou),
          h('span', null, '等待中 ' + counts.waiting),
          h('span', null, '进行中的等待 ' + waitInfo.active),
          h('span', null, '交付物 ' + counts.library)))
    }
    function ProjectRowBadge(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      var record = projectForSession(projectSnapshot, props.sessionId)
      if (!isObj(record)) return null
      var enabled = record.enabled !== false
      var label = '内置 Bunny：' + (record.workspaceTitle || '当前工作区') + (enabled ? '，已置顶' : '，已停用')
      return h(Tooltip, { label: label, side: 'bottom', portal: true },
        h('span', { className: 'dsh-ui-row-tag-wrap', role: 'img', 'aria-label': label, 'data-dsh-ui': 'project-badge', 'data-dsh-project-enabled': enabled ? 'true' : 'false' },
          h(Tag, { tone: enabled ? 'solid' : 'neutral' }, h(IconAgentPresetOutlineMedium, { size: 12 }))))
    }
    function ProjectRowTrailingBadge(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      var record = projectForSession(projectSnapshot, props.sessionId)
      if (!isObj(record)) return null
      var enabled = record.enabled !== false
      if (!enabled) return h(Tooltip, { label: '内置 Bunny 已停用', side: 'bottom', portal: true }, h('span', { className: 'dsh-ui-row-tag-wrap', 'data-dsh-ui': 'project-chip' }, h(Tag, { tone: 'neutral' }, '已停用')))
      if (nativePinned(projectSnapshot, record.sessionId)) return h(Tooltip, { label: '内置 Bunny 已置顶', side: 'bottom', portal: true }, h('span', { className: 'dsh-ui-row-tag-wrap', 'data-dsh-ui': 'project-chip' }, h(Tag, { tone: 'info' }, '已置顶')))
      return h(Tooltip, { label: '内置 Bunny 待置顶', side: 'bottom', portal: true }, h('span', { className: 'dsh-ui-row-tag-wrap', 'data-dsh-ui': 'project-chip' }, h(Tag, { tone: 'warning' }, '待置顶')))
    }
    function ProjectRowHover(props) {
      var projectSnapshot = typeof props.useProjectState === 'function' ? props.useProjectState(function (snapshot) { return snapshot }) : null
      var record = projectForSession(projectSnapshot, props.sessionId)
      if (!isObj(record)) return null
      var enabled = record.enabled !== false
      var links = itemLinksForProject(projectSnapshot, record.workspaceId)
      var rules = record.settings && typeof record.settings.rules === 'string' ? record.settings.rules : ''
      return h('div', { className: 'dsh-ui-row-hover', 'data-dsh-ui': 'project-hover' },
        h('strong', null, '内置 Bunny'),
        h('div', null, record.workspaceTitle || '当前工作区'),
        h('div', null, enabled ? '始终置顶' : '已停用'),
        h('div', null, '当前状态：' + projectStatusText(record, projectSnapshot)),
        rules.trim() ? h('div', null, '项目约定：' + rules.trim().slice(0, 80)) : null,
        links.length > 0 ? h('div', null, '关联事项：' + links.map(function (link) { return link.title }).join('、')) : null)
    }

    function TurnTail(props) {
      var state = props.useProjection(PROJECTION_KEY)
      var expandedPair = useState(false)
      var expanded = expandedPair[0]
      var setExpanded = expandedPair[1]
      var waitRowsAll = isObj(state) ? waitEntriesOf(state) : []
      var activeWaitRows = waitRowsAll.filter(function (entry) { return entry.state === 'waiting' })
      var settledWaitRows = waitRowsAll.filter(function (entry) { return entry.state !== 'waiting' })
      if ((!isObj(state) || !hasContent(state)) && activeWaitRows.length === 0 && settledWaitRows.length === 0) return null
      var ledgerCounts = isObj(state) ? countsOf(state) : { tasks: 0, library: 0, needsYou: 0, waiting: 0, running: 0, items: 0 }
      var queues = isObj(state) ? queuesOf(state) : { needsYou: [], waiting: [], running: [], holding: [], pendingAsks: [] }
      var runningTasks = queues.running
      var holdingTasks = queues.holding
      var summaryPills = []
      if (runningTasks.length > 0) summaryPills.push(h('span', { key: 'running', 'data-dsh-ui': 'turn-tail-group-pill' }, h(Tag, { tone: 'info' }, '进行中 ' + runningTasks.length)))
      if (ledgerCounts.needsYou > 0) summaryPills.push(h('span', { key: 'needs', 'data-dsh-ui': 'turn-tail-group-pill' }, h(Tag, { tone: 'warning' }, '等你处理 ' + ledgerCounts.needsYou)))
      if (holdingTasks.length > 0 || activeWaitRows.length > 0) summaryPills.push(h('span', { key: 'wait', 'data-dsh-ui': 'turn-tail-group-pill' }, h(Tag, { tone: 'info' }, '等待中 ' + (holdingTasks.length + activeWaitRows.length))))
      if (ledgerCounts.tasks > 0) summaryPills.push(h('span', { key: 'tasks', 'data-dsh-ui': 'turn-tail-group-pill' }, h(Tag, { tone: 'outline' }, '任务 ' + ledgerCounts.tasks)))
      if (ledgerCounts.library > 0) summaryPills.push(h('span', { key: 'lib', 'data-dsh-ui': 'turn-tail-group-pill' }, h(Tag, { tone: 'outline' }, '交付物 ' + ledgerCounts.library)))
      if (summaryPills.length === 0) return null
      var details = []
      if (expanded) {
        if (queues.needsYou.length > 0) {
          details.push(h('div', { key: 'needs', className: 'dsh-ui-turn-tail-group', 'data-dsh-ui': 'turn-tail-group-needs-you' },
            h('div', { className: 'dsh-ui-turn-tail-group-title' }, '等你处理（' + queues.needsYou.length + '）'),
            queues.needsYou.slice(0, 5).map(function (assignment) {
              return h('div', { key: 'nt-' + assignment.assignmentId, className: 'dsh-ui-turn-tail-row' },
                h('span', null, assignment.title), ' ', h(StatusBadge, { status: assignment.status }),
                h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(assignment.assignmentId) }, function () {}) } }, '查看任务'),
                assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(assignment.sessionId) }, function () {}) } }, '打开任务会话') : null)
            })))
        }
        if (runningTasks.length > 0) {
          details.push(h('div', { key: 'running', className: 'dsh-ui-turn-tail-group', 'data-dsh-ui': 'turn-tail-group-running' },
            h('div', { className: 'dsh-ui-turn-tail-group-title' }, '进行中（子智能体正在工作，' + runningTasks.length + '）'),
            runningTasks.slice(0, 5).map(function (assignment) {
              return h('div', { key: 'rt-' + assignment.assignmentId, className: 'dsh-ui-turn-tail-row' },
                h('span', null, assignment.title), ' ', h(StatusBadge, { status: assignment.status }),
                assignment.startedAt ? h('span', { className: 'dsh-ui-row-sub', style: { marginTop: 0 } }, '开始于 ' + formatTime(assignment.startedAt)) : null,
                assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(assignment.sessionId) }, function () {}) } }, '打开任务会话') : null)
            }),
            runningTasks.length > 5 ? h('div', { className: 'dsh-ui-turn-tail-row' }, '另有 ' + (runningTasks.length - 5) + ' 个进行中的任务') : null))
        }
        if (holdingTasks.length > 0 || activeWaitRows.length > 0) {
          details.push(h('div', { key: 'wait', className: 'dsh-ui-turn-tail-group', 'data-dsh-ui': 'turn-tail-group-waiting' },
            h('div', { className: 'dsh-ui-turn-tail-group-title' }, '等待中（不需要你立刻处理）'),
            holdingTasks.slice(0, 5).map(function (assignment) {
              var meta = taskWaitMetaOf(assignment)
              return h('div', { key: 'wt-' + assignment.assignmentId, className: 'dsh-ui-turn-tail-row' }, h('span', null, assignment.title), h('span', { className: 'dsh-ui-row-sub', style: { marginTop: 0 } }, meta ? meta.text : statusLabel(assignment.status)), assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(assignment.sessionId) }, function () {}) } }, '打开任务会话') : null)
            }),
            activeWaitRows.slice(0, 5).map(function (entry, index) {
              return h('div', { key: 'aw-' + String(entry.callId || index), className: 'dsh-ui-turn-tail-row' }, h('span', null, describeActiveWaitOf(entry)))
            })))
        }
        if (settledWaitRows.length > 0) {
          details.push(h('div', { key: 'settled', className: 'dsh-ui-turn-tail-group', 'data-dsh-ui': 'turn-tail-group-wait-results' },
            h('div', { className: 'dsh-ui-turn-tail-group-title' }, '最近等待结果'),
            settledWaitRows.slice(-3).reverse().map(function (entry, index) {
              return h('div', { key: 'sw-' + String(entry.callId || index), className: 'dsh-ui-turn-tail-row' }, h('span', null, describeSettledWaitOf(entry)))
            })))
        }
        var footerButtons = [
          h(Button, { key: 'max', type: 'button', variant: 'outline', size: 'sm', 'data-dsh-ui': 'turn-tail-hq-button', onClick: function () { callAction(function () { return props.openHqPanel() }, function () {}) } }, '打开 maximinke'),
          h(Button, { key: 'waits', type: 'button', variant: 'outline', size: 'sm', 'data-dsh-ui': 'turn-tail-waits-button', onClick: function () { callAction(function () { return props.openWaitsTab() }, function () {}) } }, '等待台'),
        ]
        if (ledgerCounts.library > 0) footerButtons.push(h(Button, { key: 'lib', type: 'button', variant: 'outline', size: 'sm', 'data-dsh-ui': 'turn-tail-library-button', onClick: function () { callAction(function () { return props.openLibraryForCurrent() }, function () {}) } }, '交付物'))
        details.push(h('div', { key: 'footer', className: 'dsh-ui-actions dsh-ui-turn-tail-group', 'data-dsh-ui': 'turn-tail-footer-actions' }, footerButtons))
      }
      return h('div', { className: 'dsh-ui-turn-tail', role: 'region', 'aria-label': 'Bunny 摘要', 'data-dsh-ui': 'turn-tail' },
        summaryPills,
        h(Button, { type: 'button', variant: 'outline', size: 'sm', 'data-dsh-ui': 'turn-tail-toggle', 'aria-expanded': expanded ? 'true' : 'false', onClick: function () { setExpanded(function (current) { return !current }) } }, expanded ? '收起摘要' : '展开摘要'),
        expanded ? h('div', { className: 'dsh-ui-turn-tail-details', 'data-dsh-ui': 'turn-tail-details' }, details) : null)
    }

    function ContextLabel(props) {
      var list = typeof props.useSessions === 'function' ? props.useSessions(function (snapshot) { return snapshot }) : null
      var sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      if (!isObj(list) || sessionId === '') return null
      var found = null
      var keys = Object.keys(list.projectionsBySession || {})
      for (var i = 0; i < keys.length; i += 1) {
        var state = stateOfSession(list, keys[i])
        if (!isObj(state) || !isObj(state.assignments)) continue
        var ids = Object.keys(state.assignments)
        for (var j = 0; j < ids.length; j += 1) {
          var a = state.assignments[ids[j]]
          if (isObj(a) && String(a.sessionId || '') === sessionId) {
            var it = state.items && state.items[a.itemId]
            found = { title: a.title, status: a.status, itemTitle: it && it.title ? it.title : '' }
            break
          }
        }
        if (found) break
      }
      if (!found) return null
      var parts = [h('span', { key: 'task' }, 'Bunny 任务：' + found.title)]
      if (found.itemTitle) parts.push(h('span', { key: 'item' }, '事项：' + found.itemTitle))
      parts.push(h('span', { key: 'status' }, '状态：' + statusLabel(found.status)))
      return h('span', { 'data-dsh-ui': 'context-label' }, h(Tag, { tone: 'outline', className: 'dsh-ui-context-tag' }, h('span', { className: 'dsh-ui-context-parts' }, parts)))
    }

    function BriefTab(props) {
      var state = props.useProjection(PROJECTION_KEY)
      var list = props.useSessions(function (snapshot) { return snapshot })
      var workspaces = props.useWorkspaces ? props.useWorkspaces(function (snapshot) { return snapshot.items }) : []
      var projectSnapshot = props.useProjectState ? props.useProjectState(function (snapshot) { return snapshot }) : null
      var tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      var params = tabInfo && tabInfo.tab && tabInfo.tab.navigation && tabInfo.tab.navigation.params ? tabInfo.tab.navigation.params : {}
      var tabActions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      if (!isObj(state)) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '事项简报' }, h('div', { className: 'dsh-ui-panel-inner' }, h('div', { className: 'dsh-ui-status', role: 'status', 'aria-live': 'polite' }, '正在加载事项简报…')))
      if (!hasContent(state)) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '事项简报' }, h('div', { className: 'dsh-ui-panel-inner' }, h('div', { className: 'dsh-ui-empty' }, '还没有事项简报。')))
      var itemId = params && typeof params.itemId === 'string' ? params.itemId : ''
      var itemsMap = isObj(state.items) ? state.items : {}
      var contexts = isObj(state.contexts) ? state.contexts : {}
      var item = itemId ? itemsMap[itemId] : undefined
      var itemList = (Array.isArray(state.itemOrder) ? state.itemOrder : []).map(function (id) { return itemsMap[id] }).filter(isObj)
      function openItem(nextItemId) { if (!tabActions) return; try { tabActions.openTab(BRIEF_TAB_KIND, { params: { itemId: nextItemId } }); setNotice(null) } catch (error) { setNotice(errorText(error)) } }
      if (!isObj(item)) {
        return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '事项简报' },
          h('div', { className: 'dsh-ui-panel-inner' },
            h('div', { className: 'dsh-ui-header' }, h('h1', { className: 'dsh-ui-title' }, '事项简报')),
            itemId && itemList.length > 0 ? h('div', { className: 'dsh-ui-alert', role: 'alert' }, '找不到对应的事项。') : null,
            notice ? h('div', { className: 'dsh-ui-notice', role: 'status' }, notice) : null,
            itemList.length > 0
              ? h(Section, { title: '选择事项', testid: 'brief-picker' }, itemList.map(function (candidate) {
                  return h('div', { key: candidate.itemId, className: 'dsh-ui-row' },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, candidate.title, ' ', h(StatusBadge, { status: candidate.status })), h('div', { className: 'dsh-ui-row-sub' }, '空间：' + (candidate.spaceId || '未指定'))),
                    h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { openItem(candidate.itemId) } }, '查看简报')))
                }))
              : h('div', { className: 'dsh-ui-empty' }, '还没有事项。')))
      }
      var context = contexts[item.itemId]
      var space = isObj(state.spaces) && state.spaces[item.spaceId] ? state.spaces[item.spaceId] : null
      var workspaceTitle = displayWorkspace(workspaces, item.workspaceId || (space ? space.workspaceId : ''), item.workspacePath || (space ? space.workspacePath : ''))
      var tasks = []
      var order = Array.isArray(state.assignmentOrder) ? state.assignmentOrder : []
      for (var i = 0; i < order.length; i += 1) { var a = isObj(state.assignments) ? state.assignments[order[i]] : undefined; if (isObj(a) && a.itemId === item.itemId) tasks.push(a) }
      var links = itemLinksForItem(projectSnapshot, typeof props.sessionId === 'string' ? props.sessionId : '', item.itemId)
      return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '事项简报' },
        h('div', { className: 'dsh-ui-panel-inner' },
          h('div', { className: 'dsh-ui-tab-head' },
            h('h1', { className: 'dsh-ui-title' }, item.title),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { if (tabActions) { try { tabActions.openTab(BRIEF_TAB_KIND, { params: {} }) } catch (error) { setNotice(errorText(error)) } } } }, '切换事项')),
          notice ? h('div', { className: 'dsh-ui-notice', role: 'status' }, notice) : null,
          h('dl', { className: 'dsh-ui-kv' },
            h('dt', null, '状态'), h('dd', null, h(StatusBadge, { status: item.status })),
            h('dt', null, '工作区'), h('dd', null, workspaceTitle),
            h('dt', null, '空间'), h('dd', null, space && space.name ? space.name : (item.spaceId || '未指定')),
            item.note ? h('dt', null, '备注') : null, item.note ? h('dd', null, item.note) : null),
          h(Section, { title: '事项简报', testid: 'brief-content-section', hint: isObj(context) && context.updatedAt ? '更新于 ' + formatTime(context.updatedAt) : '尚无简报' },
            isObj(context) && context.markdown ? h('pre', { className: 'dsh-ui-pre' }, context.markdown) : h('div', { className: 'dsh-ui-empty' }, '这个事项还没有简报。')),
          tasks.length > 0
            ? h(Section, { title: '关联任务', testid: 'brief-tasks', count: tasks.length }, tasks.map(function (task) {
                return h('div', { key: task.assignmentId, className: 'dsh-ui-row' },
                  h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.title, ' ', h(StatusBadge, { status: task.status })), h('div', { className: 'dsh-ui-row-meta' }, task.doneWhen ? '完成标准：' + task.doneWhen : '')),
                  h('div', { className: 'dsh-ui-actions' },
                    h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { if (tabActions) { try { tabActions.openTab(TASK_TAB_KIND, { params: { taskId: task.assignmentId } }) } catch (error) { setNotice(errorText(error)) } } } }, '查看任务'),
                    task.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.sessionId) }, setNotice) } }, '打开任务会话') : null))
              }))
            : null,
          links.length > 0
            ? h(Section, { title: '跨项目关联', testid: 'brief-cross-links', count: links.length }, links.map(function (link) {
                return h('div', { key: link.targetWorkspaceId + '::' + link.itemId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, link.targetWorkspaceTitle || link.targetWorkspacePath || '其他工作区'), h('div', { className: 'dsh-ui-row-meta' }, '关联事项：' + link.title)))
              }))
            : null))
    }

    function TaskTab(props) {
      var state = props.useProjection(PROJECTION_KEY)
      var list = props.useSessions(function (snapshot) { return snapshot })
      var workspaces = props.useWorkspaces ? props.useWorkspaces(function (snapshot) { return snapshot.items }) : []
      var tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      var params = tabInfo && tabInfo.tab && tabInfo.tab.navigation && tabInfo.tab.navigation.params ? tabInfo.tab.navigation.params : {}
      var tabActions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var replyState = useState(false)
      var replyOpen = replyState[0]
      var setReplyOpen = replyState[1]
      if (!isObj(state)) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '任务详情' }, h('div', { className: 'dsh-ui-panel-inner' }, h('div', { className: 'dsh-ui-status', role: 'status', 'aria-live': 'polite' }, '正在加载任务详情…')))
      if (!hasContent(state)) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '任务详情' }, h('div', { className: 'dsh-ui-panel-inner' }, h('div', { className: 'dsh-ui-empty' }, '还没有任务。')))
      var assignmentsMap = isObj(state.assignments) ? state.assignments : {}
      var taskId = params && typeof params.taskId === 'string' ? params.taskId : ''
      var assignment = taskId ? assignmentsMap[taskId] : undefined
      var taskList = (Array.isArray(state.assignmentOrder) ? state.assignmentOrder : []).map(function (id) { return assignmentsMap[id] }).filter(isObj)
      if (!isObj(assignment)) {
        return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '任务详情' },
          h('div', { className: 'dsh-ui-panel-inner' },
            h('div', { className: 'dsh-ui-header' }, h('h1', { className: 'dsh-ui-title' }, '任务详情')),
            notice ? h('div', { className: 'dsh-ui-notice', role: 'status' }, notice) : null,
            taskList.length > 0
              ? h(Section, { title: '选择任务', testid: 'task-picker' }, taskList.map(function (candidate) {
                  return h('div', { key: candidate.assignmentId, className: 'dsh-ui-row' },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, candidate.title, ' ', h(StatusBadge, { status: candidate.status })), h('div', { className: 'dsh-ui-row-sub' }, candidate.doneWhen ? '完成标准：' + candidate.doneWhen : '')),
                    h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { if (tabActions) { try { tabActions.openTab(TASK_TAB_KIND, { params: { taskId: candidate.assignmentId } }) } catch (error) { setNotice(errorText(error)) } } } }, '查看详情')))
                }))
              : h('div', { className: 'dsh-ui-empty' }, '还没有任务。')))
      }
      var item = isObj(state.items) ? state.items[assignment.itemId] : undefined
      var space = isObj(state.spaces) && item ? state.spaces[item.spaceId] : null
      var workspaceTitle = displayWorkspace(workspaces, assignment.workspaceId || (item ? item.workspaceId : ''), assignment.workspacePath || (item ? item.workspacePath : ''))
      var report = assignment.lastReportId && isObj(state.reports) ? state.reports[assignment.lastReportId] : undefined
      var taskAsks = []
      var askOrder = Array.isArray(state.taskAskOrder) ? state.taskAskOrder : []
      for (var ai = 0; ai < askOrder.length; ai += 1) { var ask = isObj(state.taskAsks) ? state.taskAsks[askOrder[ai]] : undefined; if (isObj(ask) && ask.assignmentId === assignment.assignmentId) taskAsks.push(ask) }
      var linkedDeliverables = []
      var libOrder = Array.isArray(state.libraryOrder) ? state.libraryOrder : []
      for (var li = 0; li < libOrder.length; li += 1) { var entry = isObj(state.library) ? state.library[libOrder[li]] : undefined; if (isObj(entry) && entry.taskId === assignment.assignmentId) linkedDeliverables.push(entry) }
      var sessionId = assignment.sessionId || ''
      var address = sessionId ? props.taskChatAddressFor(sessionId) : null
      var terminalTask = ['done', 'failed', 'cancelled', 'stopped'].indexOf(assignment.status) >= 0
      var sourceSessionId = typeof props.sourceSessionId === 'string' ? props.sourceSessionId : ''
      return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '任务详情' },
        h('div', { className: 'dsh-ui-panel-inner' },
          h('div', { className: 'dsh-ui-tab-head' },
            h('h1', { className: 'dsh-ui-title' }, assignment.title),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { if (tabActions) { try { tabActions.openTab(TASK_TAB_KIND, { params: {} }) } catch (error) { setNotice(errorText(error)) } } } }, '切换任务')),
          h('div', { className: 'dsh-ui-actions', style: { marginTop: '10px' } },
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: !sessionId, onClick: function () { if (sessionId) callAction(function () { return props.openTaskSession(sessionId) }, setNotice) } }, '打开任务会话'),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !address, onClick: function () { if (address && tabActions) { try { tabActions.openResource(address, { kind: 'subagentchat', preferNewPane: true }); setNotice(null) } catch (error) { setNotice(errorText(error)) } } } }, '右侧聊天'),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', 'aria-expanded': replyOpen ? 'true' : 'false', onClick: function () { setReplyOpen(function (value) { return !value }) } }, replyOpen ? '收起回复' : '回复任务'),
            terminalTask ? null : h(TaskStopButton, { sourceSessionId: sourceSessionId, assignmentId: assignment.assignmentId, title: assignment.title, onStatus: function (text) { if (typeof text === 'string') setNotice(text) } })),
          notice ? h('div', { className: 'dsh-ui-notice', role: 'status' }, notice) : null,
          replyOpen ? h('div', { 'data-dsh-ui': 'task-detail-reply-panel' }, h(TaskReplyBox, { sourceSessionId: sourceSessionId, assignmentId: assignment.assignmentId, title: assignment.title })) : null,
          h('dl', { className: 'dsh-ui-kv' },
            h('dt', null, '状态'), h('dd', null, h(StatusBadge, { status: assignment.status })),
            h('dt', null, '所属事项'), h('dd', null, item ? item.title : '未关联事项', item && tabActions ? h(Button, { type: 'button', variant: 'outline', size: 'sm', style: { marginLeft: '8px' }, onClick: function () { try { tabActions.openTab(BRIEF_TAB_KIND, { params: { itemId: item.itemId } }) } catch (error) { setNotice(errorText(error)) } } }, '打开简报') : null),
            h('dt', null, '工作区'), h('dd', null, workspaceTitle),
            h('dt', null, '空间'), h('dd', null, space && space.name ? space.name : (item ? item.spaceId : '未指定')),
            h('dt', null, '任务会话'), h('dd', null, sessionId ? sessionTitleOf(list, sessionId, '任务会话') : '尚未建立'),
            assignment.startedAt ? h('dt', null, '开始时间') : null, assignment.startedAt ? h('dd', null, formatTime(assignment.startedAt)) : null,
            assignment.finishedAt ? h('dt', null, '结束时间') : null, assignment.finishedAt ? h('dd', null, formatTime(assignment.finishedAt)) : null),
          h(Section, { title: '任务说明', testid: 'task-instructions' },
            h('dl', { className: 'dsh-ui-kv' }, h('dt', null, '你的原话'), h('dd', null, assignment.userWords || '未记录'), h('dt', null, '完成标准'), h('dd', null, assignment.doneWhen || '未记录')),
            assignment.content ? h('pre', { className: 'dsh-ui-pre' }, assignment.content) : null),
          report
            ? h(Section, { title: '最近报告', testid: 'task-last-report' }, h('div', { className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, report.summary || '暂无摘要'), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '结果：' + (report.stopReason === 'completed' ? '已完成' : String(report.stopReason || '进行中'))), h('span', null, report.delivered ? '已投递' : '待投递'), h('span', null, formatTime(report.at))), report.outputExcerpt ? h('pre', { className: 'dsh-ui-pre' }, report.outputExcerpt) : null)))
            : null,
          taskAsks.length > 0
            ? h(Section, { title: '任务提问', testid: 'task-asks', count: taskAsks.length }, taskAsks.map(function (ask) {
                return h('div', { key: ask.askId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, ask.question), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '状态：' + (ask.status === 'pending' ? '等你回答' : ask.status === 'resolved' ? '已回答' : String(ask.status || '已记录'))), ask.options && ask.options.length ? h('span', null, '选项：' + ask.options.join(' / ')) : null)))
              }))
            : null,
          linkedDeliverables.length > 0
            ? h(Section, { title: '关联交付', testid: 'task-deliverables', count: linkedDeliverables.length }, linkedDeliverables.map(function (entry) {
                return h('div', { key: entry.deliverableId, className: 'dsh-ui-row' },
                  h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, entry.title, ' ', h(Tag, { tone: 'outline' }, roleLabel(entry.role))), h('div', { className: 'dsh-ui-row-meta' }, entry.path || '无文件路径')),
                  h('div', { className: 'dsh-ui-actions' },
                    entry.path && tabActions ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { try { var targetSession = entry.taskId && assignmentsMap[entry.taskId] ? assignmentsMap[entry.taskId].sessionId : sessionId; tabActions.openResource(fileAddressFor(targetSession, assignment.workspacePath || '', entry.path)) } catch (error) { setNotice(errorText(error)) } } }, '预览') : null,
                    sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(sessionId) }, setNotice) } }, '来源会话') : null))
              }))
            : null))
    }

    function fingerprintOfList(list) {
      var projections = list && list.projectionsBySession ? list.projectionsBySession : {}
      var parts = []
      Object.keys(projections).forEach(function (sid) {
        var snap = projections[sid]
        var value = snap && snap.values ? snap.values[PROJECTION_KEY] : undefined
        parts.push(sid + ':' + (isObj(value) ? String(value.revision || 0) : '0'))
      })
      return parts.join('|')
    }
    function LibraryTab(props) {
      var list = props.useSessions(function (snapshot) { return snapshot })
      var tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      var tabActions = tabInfo && tabInfo.tab ? tabInfo.tab.actions : null
      var tokenRef = useRef(0)
      var phaseState = useState('loading')
      var phase = phaseState[0]
      var setPhase = phaseState[1]
      var dataState = useState(null)
      var data = dataState[0]
      var setData = dataState[1]
      var errorState = useState(null)
      var error = errorState[0]
      var setError = errorState[1]
      var cursorState = useState(0)
      var cursor = cursorState[0]
      var setCursor = cursorState[1]
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var fingerprint = fingerprintOfList(list)
      function loadLibrary(opts) {
        var token = ++tokenRef.current
        setPhase('loading')
        setError(null)
        var query = new URLSearchParams()
        query.set('cursor', String(opts.cursor || 0))
        query.set('role', opts.role || 'all')
        if (opts.refresh) query.set('refresh', '1')
        fetch(LIBRARY_PATH + '?' + query.toString(), { method: 'GET', headers: { accept: 'application/json' } })
          .then(function (response) { return response.text().then(function (text) { var body = null; try { body = JSON.parse(text) } catch (parseError) { body = null }; if (!response.ok || !body || body.ok !== true) { var failure = new Error('交付物数据读取失败'); failure.code = body && body.error && body.error.code ? String(body.error.code) : ''; failure.status = response.status; throw failure } return body }) })
          .then(function (body) { if (token !== tokenRef.current) return; setData(body); setPhase('ready'); setError(null) })
          .catch(function (failure) { if (token !== tokenRef.current) return; setError({ code: failure && failure.code ? failure.code : '', message: projectErrorText(failure) }); setPhase('error'); setData(null) })
      }
      useEffect(function () { loadLibrary({ cursor: cursor, role: 'all' }); return function () { tokenRef.current += 1 } }, [cursor, fingerprint])
      var headerTitle = h('div', { className: 'dsh-ui-tab-head' },
        h('h1', { className: 'dsh-ui-title' }, '交付物'),
        data && phase === 'ready' && data.total > 0 ? h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { loadLibrary({ cursor: cursor, role: 'all', refresh: true }) } }, '刷新')) : null)
      if (phase === 'loading') return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '交付物' }, h('div', { className: 'dsh-ui-panel-inner' }, headerTitle, h('div', { className: 'dsh-ui-status', role: 'status', 'aria-live': 'polite' }, '正在加载交付物…')))
      if (phase === 'error') return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '交付物' }, h('div', { className: 'dsh-ui-panel-inner' }, headerTitle, h('div', { className: 'dsh-ui-alert', role: 'alert' }, h('strong', null, '交付物读取失败'), h('div', null, error && error.message ? error.message : '请稍后重试。'), h('div', { style: { marginTop: '8px' } }, h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { loadLibrary({ cursor: cursor, role: 'all', refresh: true }) } }, '重试')))))
      if (!data || data.total === 0) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '交付物' }, h('div', { className: 'dsh-ui-panel-inner' }, headerTitle, h('div', { className: 'dsh-ui-empty', role: 'status' }, '还没有交付物或证据。')))
      var entries = Array.isArray(data.entries) ? data.entries : []
      var deliverablesPage = entries.filter(function (entry) { return entry.role === 'deliverable' })
      var evidencePage = entries.filter(function (entry) { return entry.role === 'evidence' })
      var pageInfo = data.page || { index: 1, count: 1, limit: data.limit, cursor: data.cursor, nextCursor: data.nextCursor }
      var counts = data.counts || { deliverable: 0, evidence: 0 }
      var allCounts = data.allCounts || counts
      function entryRow(entry) {
        var sourceSession = entry.sourceTaskSessionId || entry.sourceSessionId
        return h('div', { key: entry.sourceSessionId + ':' + entry.deliverableId, className: 'dsh-ui-row' },
          h('div', { className: 'dsh-ui-row-main' },
            h('div', { className: 'dsh-ui-row-title' }, entry.title, ' ', h(Tag, { tone: 'outline' }, roleLabel(entry.role))),
            h('div', { className: 'dsh-ui-row-sub' }, entry.summary || ''),
            h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '事项：' + entry.itemTitle), h('span', null, '任务：' + entry.taskTitle)),
            h('div', { className: 'dsh-ui-row-meta dsh-ui-meta-line' }, h('span', null, entry.path ? '文件：' + entry.path : '无文件路径'), entry.createdAt ? h('span', null, formatTime(entry.createdAt)) : null)),
          h('div', { className: 'dsh-ui-actions' },
            h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: !entry.path || !sourceSession, onClick: function () { if (!entry.path || !sourceSession) return; try { var address = fileAddressFor(sourceSession, entry.workspacePath || entry.sourceCwd || '', entry.path); if (tabActions) tabActions.openResource(address); else if (props.openDeliverablePreview) callAction(function () { return props.openDeliverablePreview(entry) }, setNotice) } catch (failure) { setNotice(errorText(failure)) } } }, '预览'),
            h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !sourceSession, onClick: function () { if (sourceSession) callAction(function () { return props.openSourceSession(sourceSession) }, setNotice) } }, '来源会话')))
      }
      return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '交付物' },
        h('div', { className: 'dsh-ui-panel-inner' },
          headerTitle,
          notice ? h('div', { className: 'dsh-ui-notice', role: 'status' }, notice) : null,
          h('div', { className: 'dsh-ui-summary' }, h(Tag, { tone: 'outline' }, '交付物 ' + allCounts.deliverable), h(Tag, { tone: 'outline' }, '证据 ' + allCounts.evidence), h(Tag, { tone: 'outline' }, '共 ' + data.total + ' 条'), h(Tag, { tone: 'outline' }, '每页 ' + data.limit + ' 条')),
          deliverablesPage.length > 0 ? h(Section, { title: '交付物', testid: 'library-deliverables', count: counts.deliverable }, deliverablesPage.map(entryRow)) : null,
          evidencePage.length > 0 ? h(Section, { title: '证据', testid: 'library-evidence', count: counts.evidence }, evidencePage.map(entryRow)) : null,
          data.total > 0 ? h('div', { className: 'dsh-ui-pagination' }, h('span', { className: 'dsh-ui-meta-line' }, h('span', null, '第 ' + pageInfo.index + ' / ' + pageInfo.count + ' 页'), h('span', null, '共 ' + data.total + ' 条')), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: data.cursor <= 0, onClick: function () { setCursor(Math.max(0, data.cursor - data.limit)) } }, '上一页'), h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: !data.hasMore || data.nextCursor === null || data.nextCursor === undefined, onClick: function () { if (data.nextCursor !== null && data.nextCursor !== undefined) setCursor(data.nextCursor) } }, '下一页'))) : null))
    }

    function WaitsTab(props) {
      var runtimeSnapshot = props.useRuntimeState ? props.useRuntimeState(function (snapshot) { return snapshot }) : { runtime: null, error: '' }
      var runtime = runtimeSnapshot.runtime
      var runtimeError = runtimeSnapshot.error || ''
      var list = props.useSessions(function (state) { return state })
      var workspaces = props.useWorkspaces ? props.useWorkspaces(function (state) { return state.items }) : []
      var current = collectSources(list)
      var agg = aggregateFromSources(current.sources, list, workspaces)
      var model = buildWaitModel(list, runtime)
      var runningTasks = agg.allWaiting.filter(function (task) { return task.assignment.status === 'running' })
      var waitingTasks = agg.allWaiting.filter(function (task) { return task.assignment.status !== 'running' })
      var groups = model.activeGroups
      var settled = model.settled.slice(-8).reverse()
      return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '等待台' },
        h('div', { className: 'dsh-ui-panel-inner' },
          h('div', { className: 'dsh-ui-header' },
            h('h1', { className: 'dsh-ui-title' }, '等待台'),
            h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { props.refreshRuntime() } }, '刷新状态'))),
          runtimeError ? h('div', { className: 'dsh-ui-alert', role: 'alert' }, '后台等待状态暂时读取失败：' + runtimeError) : null,
          h('div', { className: 'dsh-ui-summary' }, h(Tag, { tone: 'outline' }, '正在等待 ' + (model.counts.active + waitingTasks.length)), runningTasks.length > 0 ? h(Tag, { tone: 'info' }, '任务进行中 ' + runningTasks.length) : null, h(Tag, { tone: 'outline' }, '等待中的任务 ' + waitingTasks.length), h(Tag, { tone: 'outline' }, '后台任务 ' + model.counts.monitors), h(Tag, { tone: 'outline' }, '最近结果 ' + model.counts.settled)),
          runningTasks.length > 0
            ? h(Section, { title: '进行中任务', testid: 'waits-running', count: runningTasks.length, hint: '子智能体正在工作，可打开任务会话查看实时过程' },
                runningTasks.map(function (task) {
                  return h('div', { key: 'rn-' + task.assignment.assignmentId, className: 'dsh-ui-row' },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub' }, task.assignment.startedAt ? '开始于 ' + formatTime(task.assignment.startedAt) : '进行中')),
                    h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, function () {}) } }, '查看任务'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, function () {}) } }, '打开任务会话') : null))
                }))
            : null,
          model.active.length + waitingTasks.length > 0
            ? h(Section, { title: '正在等待', testid: 'waits-active', count: model.counts.active + waitingTasks.length },
                waitingTasks.map(function (task) {
                  var meta = taskWaitMetaOf(task.assignment)
                  return h('div', { key: 'wt-' + task.assignment.assignmentId, className: 'dsh-ui-row' },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub' }, meta ? meta.text : '等待中')),
                    h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, function () {}) } }, '查看任务'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, function () {}) } }, '打开任务会话') : null))
                }),
                groups.map(function (group) {
                  return h('div', { key: 'wg-' + group.kind, className: 'dsh-ui-row', 'data-dsh-ui': 'wait-group', 'data-wait-kind': group.kind },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, group.label), group.rows.map(function (entry, index) { return h('div', { key: 'wr-' + String(entry.callId || index), className: 'dsh-ui-row-sub' }, describeActiveWaitOf(entry)) })))
                }))
            : null,
          model.monitors.length > 0
            ? h(Section, { title: '后台任务', testid: 'waits-monitors', count: model.monitors.length },
                model.monitors.map(function (monitor) {
                  return h('div', { key: 'mon-' + String(monitor.monitorId || monitor.jobId || ''), className: 'dsh-ui-row' },
                    h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, monitor.label || '后台任务', ' ', h(Tag, { tone: monitor.status === 'running' ? 'info' : monitor.status === 'stopped' ? 'warning' : 'outline' }, monitor.status === 'running' ? '进行中' : monitor.status === 'closed' ? '已结束' : monitor.status === 'stopped' ? '已停止' : '进行中')), h('div', { className: 'dsh-ui-row-meta dsh-ui-meta-line' }, h('span', null, '开始于 ' + formatTime(monitor.startedAt)), monitor.expiresAt ? h('span', null, '到期 ' + formatTime(monitor.expiresAt)) : null, monitor.lineCount ? h('span', null, '已输出 ' + monitor.lineCount + ' 行') : null)))
                }))
            : null,
          settled.length > 0
            ? h(Section, { title: '最近结果', testid: 'waits-settled', count: model.counts.settled }, settled.map(function (entry, index) {
                return h('div', { key: 'ws-' + String(entry.callId || index), className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, waitOutcomeLabelOf(entry)), h('div', { className: 'dsh-ui-row-sub' }, describeSettledWaitOf(entry))))
              }))
            : null,
          model.active.length + waitingTasks.length + model.monitors.length + settled.length === 0 ? h('div', { className: 'dsh-ui-empty', role: 'status' }, '没有正在等待的事项或后台任务。') : null))
    }

    function BriefTitle() { return h('span', null, '事项简报') }
    function TaskTitle() { return h('span', null, '任务详情') }
    function LibraryTitle() { return h('span', null, '交付物') }
    function WaitsTitle() { return h('span', null, '等待台') }

    function ProjectSettingsSection(props) {
      var project = props.project
      var rulesState = useState(project && project.settings ? project.settings.rules : '')
      var rules = rulesState[0]
      var setRules = rulesState[1]
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      useEffect(function () { setRules(project && project.settings ? String(project.settings.rules || '') : '') }, [project && project.workspaceId, project && project.settings && project.settings.rules])
      if (!isObj(project)) return null
      var links = Array.isArray(project.itemLinks) ? project.itemLinks : []
      var candidates = Array.isArray(props.candidates) ? props.candidates : []
      var workspaceTitle = project.workspaceTitle || props.workspaceTitle || '当前工作区'
      function save() {
        if (busy) return
        setBusy(true); setNotice(null)
        callAction(function () { return props.saveProjectSettings(project.workspaceId, { rules: rules }) }, setNotice).then(function (result) { setBusy(false); if (result && result.ok !== false) setNotice('项目设置已保存。') })
      }
      return h('section', { className: 'dsh-ui-section', 'data-dsh-ui': 'project-settings-section', role: 'region', 'aria-label': '项目设置' },
        h('div', { className: 'dsh-ui-section-head' }, h('h2', { className: 'dsh-ui-section-title dsh-ui-meta-line' }, h('span', null, '项目设置'), h('span', null, workspaceTitle)), h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { props.closeProjectSettings() } }, '关闭')),
        notice ? h('div', { className: notice.indexOf('失败') >= 0 ? 'dsh-ui-alert' : 'dsh-ui-notice', role: 'status' }, notice) : null,
        h('dl', { className: 'dsh-ui-kv' }, h('dt', null, '内置 Bunny'), h('dd', null, project.enabled === false ? '已停用' : '已启用'), h('dt', null, '置顶状态'), h('dd', null, projectStatusText(project, props.projectSnapshot)), h('dt', null, '会话状态'), h('dd', null, project.sessionId ? '已创建' : '尚未创建')),
        h('div', { className: 'dsh-ui-field' }, h('label', { htmlFor: 'ui-project-rules' }, '项目约定'), h('textarea', { id: 'ui-project-rules', className: 'dsh-ui-textarea', value: rules, maxLength: 2000, placeholder: '例如：本项目的约定、验收要求与注意事项', 'data-dsh-ui': 'project-rules-input', onChange: function (event) { setRules(event.target.value) } })),
        h('div', { className: 'dsh-ui-actions', style: { marginTop: '8px' } }, h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy, 'data-dsh-ui': 'project-settings-save-button', onClick: save }, busy ? '正在保存…' : '保存设置'), h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return project.enabled === false ? props.openProjectBunny(project.workspaceId) : props.disableProjectBunny(project.workspaceId) }, setNotice) } }, project.enabled === false ? '重新启用' : '停用内置 Bunny')),
        h('div', { className: 'dsh-ui-field' },
          h('div', { className: 'dsh-ui-section-title', style: { fontSize: '12px' } }, '关联其他工作区的事项'),
          links.length > 0 ? links.map(function (link) { return h('div', { key: link.sourceSessionId + '::' + link.itemId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, link.title), h('div', { className: 'dsh-ui-row-meta' }, '来源工作区：' + (link.sourceWorkspaceId ? resolveWorkspaceTitle(props.workspaces, link.sourceWorkspaceId, link.sourceWorkspacePath) : '未关联'))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.unlinkProjectItem(project.workspaceId, { itemId: link.itemId, sourceSessionId: link.sourceSessionId }) }, setNotice) } }, '取消关联'))) }) : h('div', { className: 'dsh-ui-muted' }, '还没有关联其他工作区的事项。'),
          candidates.length > 0 ? candidates.map(function (candidate) { return h('div', { key: candidate.sourceSessionId + '::' + candidate.item.itemId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, candidate.item.title), h('div', { className: 'dsh-ui-row-meta' }, '来自：' + resolveWorkspaceTitle(props.workspaces, candidate.workspaceId, candidate.workspacePath))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.linkProjectItem(project.workspaceId, { itemId: candidate.item.itemId, sourceSessionId: candidate.sourceSessionId, title: candidate.item.title, sourceWorkspaceId: candidate.workspaceId, sourceWorkspacePath: candidate.workspacePath }) }, setNotice) } }, '关联'))) }) : h('div', { className: 'dsh-ui-muted' }, '没有可以关联的其他事项。')))
    }

    function MaximinkePanel(props) {
      var list = props.useSessions(function (state) { return state })
      var workspaces = props.useWorkspaces ? props.useWorkspaces(function (state) { return state.items }) : []
      var projectSnapshot = props.useProjectState ? props.useProjectState(function (snapshot) { return snapshot }) : emptyProjectSnapshot()
      var settingsTarget = props.useProjectSettingsTarget ? props.useProjectSettingsTarget(function (value) { return value }) : ''
      var runtimeSnapshot = props.useRuntimeState ? props.useRuntimeState(function (value) { return value }) : { runtime: null, error: '' }
      var decisionSnapshot = props.useDecisionState ? props.useDecisionState(function (value) { return value }) : { phase: 'ready', items: [], error: '' }
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      if (list === null || list === undefined) return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': 'maximinke' }, h('div', { className: 'dsh-ui-panel-inner' }, h('div', { className: 'dsh-ui-status', role: 'status', 'aria-live': 'polite' }, '正在加载工作区与任务…')))
      var collected = collectSources(list)
      var agg = aggregateFromSources(collected.sources, list, workspaces)
      var runtime = runtimeSnapshot.runtime
      var waits = buildWaitModel(list, runtime)
      var ledgerCounts = { items: 0, tasks: 0, waiting: 0, needsYou: 0, deliverables: 0, evidence: 0 }
      for (var s = 0; s < collected.sources.length; s += 1) { var c = countsOf(collected.sources[s].state); ledgerCounts.items += c.items; ledgerCounts.tasks += c.tasks; ledgerCounts.waiting += c.waiting; ledgerCounts.needsYou += c.needsYou; ledgerCounts.deliverables += c.deliverables; ledgerCounts.evidence += c.evidence }
      ledgerCounts.needsYou = agg.allNeedsYou.length + agg.pendingAsks.length
      ledgerCounts.tasks = agg.tasks.length
      ledgerCounts.waiting = agg.allWaiting.length
      var runningTasks = agg.allWaiting.filter(function (task) { return task.assignment.status === 'running' })
      var holdingTasks = agg.allWaiting.filter(function (task) { return task.assignment.status !== 'running' })
      var projectRows = buildProjectRows(agg.spaces, agg.items, agg.tasks, workspaces)
      var workspaceMap = {}
      var workspaceRows = []
      for (var wi = 0; wi < workspaces.length; wi += 1) {
        var ws = workspaces[wi]
        if (!isObj(ws)) continue
        var wid = String(ws.workspaceId || ws.id || '')
        if (wid === '') continue
        workspaceMap[wid] = true
        var rec = projectSnapshot && projectSnapshot.byId ? projectSnapshot.byId[wid] : null
        var ledgerRow = null
        for (var pr = 0; pr < projectRows.length; pr += 1) if (projectRows[pr].workspaceId === wid) { ledgerRow = projectRows[pr]; break }
        workspaceRows.push({ workspaceId: wid, title: String(ws.title || ws.id || '项目'), path: typeof ws.path === 'string' ? ws.path : (typeof ws.mainDirectory === 'string' ? ws.mainDirectory : (typeof ws.defaultPath === 'string' ? ws.defaultPath : '')), record: isObj(rec) ? rec : null, ledger: ledgerRow, counts: { items: ledgerRow ? ledgerRow.itemCount : 0, tasks: ledgerRow ? ledgerRow.taskCount : 0, needsYou: ledgerRow ? ledgerRow.needsYouCount : 0, waiting: ledgerRow ? ledgerRow.waitingCount : 0 } })
      }
      for (var pr2 = 0; pr2 < projectRows.length; pr2 += 1) {
        if (projectRows[pr2].workspaceId && workspaceMap[projectRows[pr2].workspaceId]) continue
        workspaceRows.push({ workspaceId: projectRows[pr2].workspaceId, title: projectRows[pr2].title, path: projectRows[pr2].workspacePath, record: projectRows[pr2].workspaceId && projectSnapshot && projectSnapshot.byId ? projectSnapshot.byId[projectRows[pr2].workspaceId] : null, ledger: projectRows[pr2], counts: { items: projectRows[pr2].itemCount, tasks: projectRows[pr2].taskCount, needsYou: projectRows[pr2].needsYouCount, waiting: projectRows[pr2].waitingCount } })
      }
      var settingsRecord = settingsTarget && projectSnapshot && projectSnapshot.byId ? projectSnapshot.byId[settingsTarget] : null
      var settingsWorkspace = null
      for (var sw = 0; sw < workspaceRows.length; sw += 1) if (workspaceRows[sw].workspaceId === settingsTarget) { settingsWorkspace = workspaceRows[sw]; break }
      var linkCandidates = agg.items.filter(function (candidate) { var already = settingsRecord && Array.isArray(settingsRecord.itemLinks) && settingsRecord.itemLinks.some(function (link) { return link.itemId === candidate.item.itemId && link.sourceSessionId === candidate.sourceSessionId }); return !already && (!settingsRecord || candidate.workspaceId !== settingsRecord.workspaceId) })
      var pendingDecisions = decisionSnapshot && Array.isArray(decisionSnapshot.items) ? decisionSnapshot.items.length : 0
      var content = []
      if (pendingDecisions > 0) content.push(h('div', { key: 'decisions-banner', className: 'dsh-ui-notice', role: 'status' }, '代办: ' + pendingDecisions, h(Button, { type: 'button', variant: 'primary', size: 'sm', style: { marginLeft: '8px' }, onClick: function () { callAction(function () { return props.openNeedsYouPanel() }, setNotice) } }, '去处理')))
      if (collected.errors.length > 0) content.push(h('div', { key: 'errors', className: 'dsh-ui-alert', role: 'alert' }, h('strong', null, '部分数据读取失败。'), h('div', { style: { marginTop: '6px' } }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.retryDataLoad(collected.errors.map(function (e) { return e.sessionId })) }, setNotice) } }, '重新读取'))))
      if (projectSnapshot && projectSnapshot.phase === 'error') content.push(h('div', { key: 'proj-error', className: 'dsh-ui-alert', role: 'alert' }, '工作区与内置 Bunny 状态读取失败：' + (projectSnapshot.error || '请稍后重试'), h(Button, { type: 'button', variant: 'outline', size: 'sm', style: { marginLeft: '8px' }, onClick: function () { callAction(function () { return props.retryProjectLoad() }, setNotice) } }, '重试')))
      if (notice) content.push(h('div', { key: 'notice', className: 'dsh-ui-notice', role: 'status' }, notice))
      content.push(h(Section, { key: 'projects', title: '工作区与内置 Bunny', testid: 'maximinke-projects', count: workspaceRows.length },
        workspaceRows.length > 0
          ? workspaceRows.map(function (row) {
              var rec = row.record
              var enabled = !rec || rec.enabled !== false
              var status = projectStatusText(rec, projectSnapshot)
              return h('div', { key: 'ws-' + row.workspaceId, className: 'dsh-ui-row', 'data-dsh-ui': 'workspace-row' },
                h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, h(IconAgentPresetOutlineMedium, { size: 14 }), row.title, ' ', h(Tag, { tone: status === '已置顶' ? 'info' : 'outline' }, status)), h('div', { className: 'dsh-ui-row-meta dsh-ui-meta-line' },
                  h('span', null, enabled ? '内置 Bunny 已启用' : '内置 Bunny 已停用'),
                  row.counts.items > 0 ? h('span', null, '事项 ' + row.counts.items) : null,
                  row.counts.tasks > 0 ? h('span', null, '任务 ' + row.counts.tasks) : null,
                  row.counts.needsYou > 0 ? h('span', null, '等你处理 ' + row.counts.needsYou) : null,
                  row.counts.waiting > 0 ? h('span', null, '等待中 ' + row.counts.waiting) : null)),
                h('div', { className: 'dsh-ui-actions' },
                  enabled ? h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { callAction(function () { return props.openProjectBunny(row.workspaceId) }, setNotice) } }, rec && rec.sessionId ? '打开 Bunny' : '创建并打开') : null,
                  enabled ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.disableProjectBunny(row.workspaceId) }, setNotice) } }, '停用') : h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { callAction(function () { return props.openProjectBunny(row.workspaceId) }, setNotice) } }, '重新启用'),
                  h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { props.openProjectSettings(row.workspaceId) } }, '项目设置')))
            })
          : h('div', { className: 'dsh-ui-empty' }, '还没有注册工作区。')))
      if (settingsTarget && isObj(settingsRecord)) content.push(h(ProjectSettingsSection, { key: 'settings', project: settingsRecord, projectSnapshot: projectSnapshot, workspaces: workspaces, candidates: linkCandidates, saveProjectSettings: props.saveProjectSettings, closeProjectSettings: props.closeProjectSettings, linkProjectItem: props.linkProjectItem, unlinkProjectItem: props.unlinkProjectItem, disableProjectBunny: props.disableProjectBunny, openProjectBunny: props.openProjectBunny, workspaceTitle: settingsWorkspace ? settingsWorkspace.title : '' }))
      if (agg.allNeedsYou.length > 0 || agg.pendingAsks.length > 0) content.push(h(Section, { key: 'needs', title: '等你处理', testid: 'maximinke-needs-you', count: agg.allNeedsYou.length + agg.pendingAsks.length, hint: '需要你确认或回答后才能继续' },
        agg.allNeedsYou.map(function (task) { return h('div', { key: 'ny-' + task.assignment.assignmentId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '事项：' + task.itemTitle), h('span', null, '工作区：' + task.workspaceTitle), h('span', null, '来源会话：' + task.sourceTitle))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, setNotice) } }, '查看任务'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, setNotice) } }, '打开任务会话') : null)) }),
        agg.pendingAsks.map(function (entry) { return h('div', { key: 'ask-' + entry.ask.askId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, '任务在等你回答', ' ', h(Tag, { tone: 'warning' }, '待回答')), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, entry.ask.question), entry.task ? h('span', null, '任务：' + entry.task.assignment.title) : null)), h('div', { className: 'dsh-ui-actions' }, entry.task ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(entry.sourceSessionId, entry.task.assignment.assignmentId) }, setNotice) } }, '去回答') : null)) })))
      if (runningTasks.length > 0) content.push(h(Section, { key: 'running', title: '进行中', testid: 'maximinke-running', count: runningTasks.length, hint: '子智能体正在工作，可打开任务会话查看实时过程' }, runningTasks.map(function (task) { return h('div', { key: 'run-' + task.sourceSessionId + ':' + task.assignment.assignmentId, className: 'dsh-ui-row', 'data-dsh-ui': 'running-task-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '事项：' + task.itemTitle), h('span', null, '工作区：' + task.workspaceTitle), task.assignment.startedAt ? h('span', null, '开始于 ' + formatTime(task.assignment.startedAt)) : null, h('span', null, task.assignment.sessionId ? '已启动子会话' : '尚未分配子会话'))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, setNotice) } }, '查看任务'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, setNotice) } }, '打开任务会话') : null)) })))
      if (holdingTasks.length > 0 || waits.active.length > 0) {
        var waitContent = []
        holdingTasks.map(function (task) { var meta = taskWaitMetaOf(task.assignment); waitContent.push(h('div', { key: 'wt-' + task.assignment.assignmentId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub' }, meta ? meta.text : '等待中')), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, setNotice) } }, '查看任务'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, setNotice) } }, '打开任务会话') : null))) })
        waits.activeGroups.map(function (group) { waitContent.push(h('div', { key: 'wg-' + group.kind, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, group.label), group.rows.map(function (entry, idx) { return h('div', { key: 'w-' + group.kind + idx, className: 'dsh-ui-row-sub' }, describeActiveWaitOf(entry)) })))) })
        content.push(h(Section, { key: 'waiting', title: '等待中', testid: 'maximinke-waiting', count: holdingTasks.length + waits.active.length, hint: '不需要你立刻处理' }, waitContent))
      }
      if (agg.items.length > 0) content.push(h(Section, { key: 'items', title: '事项', testid: 'maximinke-items', count: agg.items.length }, agg.items.map(function (itemRow) { return h('div', { key: 'item-' + itemRow.sourceSessionId + ':' + itemRow.item.itemId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, itemRow.item.title, ' ', h(StatusBadge, { status: itemRow.item.status })), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '工作区：' + itemRow.workspaceTitle), h('span', null, '空间：' + itemRow.spaceName), h('span', null, '任务 ' + itemRow.taskCount + ' 项'), h('span', null, itemRow.hasBrief ? '已有简报' : '尚未填写简报'))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openItemBrief(itemRow.sourceSessionId, itemRow.item.itemId) }, setNotice) } }, '查看简报'))) })))
      if (agg.tasks.length > 0) content.push(h(Section, { key: 'tasks', title: '任务', testid: 'maximinke-tasks', count: agg.tasks.length }, agg.tasks.map(function (task) { return h('div', { key: 'task-' + task.sourceSessionId + ':' + task.assignment.assignmentId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, task.assignment.title, ' ', h(StatusBadge, { status: task.assignment.status })), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '事项：' + task.itemTitle), h('span', null, '工作区：' + task.workspaceTitle), h('span', null, '来源会话：' + task.sourceTitle))), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskDetail(task.sourceSessionId, task.assignment.assignmentId) }, setNotice) } }, '查看详情'), task.assignment.sessionId ? h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openTaskSession(task.assignment.sessionId) }, setNotice) } }, '打开任务会话') : null)) })))
      if (agg.deliverables.length > 0) content.push(h(Section, { key: 'deliverables', title: '交付物', testid: 'maximinke-deliverables', count: agg.deliverables.length },
        agg.deliverables.slice(0, 12).map(function (entry) { var row = entry.entry; return h('div', { key: 'del-' + entry.sourceSessionId + ':' + row.deliverableId, className: 'dsh-ui-row' }, h('div', { className: 'dsh-ui-row-main' }, h('div', { className: 'dsh-ui-row-title' }, row.title, ' ', h(Tag, { tone: 'outline' }, roleLabel(row.role))), h('div', { className: 'dsh-ui-row-sub' }, row.summary || ''), h('div', { className: 'dsh-ui-row-sub dsh-ui-meta-line' }, h('span', null, '事项：' + entry.itemTitle), h('span', null, '任务：' + entry.taskTitle))), h('div', { className: 'dsh-ui-actions' }, row.path ? h(Button, { type: 'button', variant: 'primary', size: 'sm', onClick: function () { callAction(function () { return props.openDeliverablePreview(entry) }, setNotice) } }, '预览') : null, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.openDeliverableSource(entry) }, setNotice) } }, '来源会话'))) }),
        agg.deliverables.length > 12 ? h('div', { className: 'dsh-ui-footer-note' }, '另有 ' + (agg.deliverables.length - 12) + ' 条交付物') : null,
        h('div', { className: 'dsh-ui-actions', style: { marginTop: '8px' } }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { var source = collected.sources.length > 0 ? collected.sources[0].sessionId : ''; callAction(function () { return props.openLibraryTab(source, {}) }, setNotice) } }, '打开交付物'))))
      if (content.length === 0) content.push(h('div', { key: 'empty', className: 'dsh-ui-empty', role: 'status' }, h('strong', null, '还没有事项、任务或交付物')))
      var totalItems = projectRows.reduce(function (sum, row) { return sum + row.itemCount }, 0) || agg.items.length
      var totalNeeds = agg.allNeedsYou.length + agg.pendingAsks.length
      var totalWaiting = holdingTasks.length + waits.active.length
      return h('div', { className: 'dsh-ui-panel', 'data-dsh-ui': 'maximinke-panel', role: 'region', 'aria-label': 'maximinke' },
        h('div', { className: 'dsh-ui-panel-inner' },
          h('div', { className: 'dsh-ui-header' }, h('h1', { className: 'dsh-ui-title' }, 'maximinke'), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { callAction(function () { return props.retryProjectLoad() }, setNotice) } }, '同步工作区'), h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { props.refreshRuntime() } }, '刷新状态'))),
          h('div', { className: 'dsh-ui-summary', 'aria-label': '统计' },
            h(Tag, { tone: 'outline' }, '工作区 ' + workspaceRows.length),
            h(Tag, { tone: 'outline' }, '事项 ' + totalItems),
            h(Tag, { tone: 'outline' }, '任务 ' + agg.tasks.length),
            runningTasks.length > 0 ? h(Tag, { tone: 'info' }, '进行中 ' + runningTasks.length) : null,
            h(Tag, { tone: 'outline' }, '等你处理 ' + totalNeeds),
            h(Tag, { tone: 'outline' }, '等待中 ' + totalWaiting),
            h(Tag, { tone: 'outline' }, '交付物 ' + agg.deliverables.length),
            pendingDecisions > 0 ? h(Tag, { tone: 'warning' }, '代办: ' + pendingDecisions) : null),
          content))
    }

    function NeedsYouPanel(props) {
      var decisionSnapshot = props.useDecisionState ? props.useDecisionState(function (snapshot) { return snapshot }) : { phase: 'loading', items: [], error: '' }
      var list = props.useSessions ? props.useSessions(function (state) { return state }) : null
      var items = decisionSnapshot && Array.isArray(decisionSnapshot.items) ? decisionSnapshot.items : []
      var draftsState = useState({})
      var drafts = draftsState[0]
      var setDrafts = draftsState[1]
      var noticeState = useState(null)
      var notice = noticeState[0]
      var setNotice = noticeState[1]
      var busyState = useState(false)
      var busy = busyState[0]
      var setBusy = busyState[1]
      var questionDraftsState = useState({})
      var questionDrafts = questionDraftsState[0]
      var setQuestionDrafts = questionDraftsState[1]
      function setDecision(id, value) { setDrafts(function (prev) { var next = Object.assign({}, prev); next[id] = value; return next }) }
      function questionDraftOf(id) { var d = questionDrafts[id]; return isObj(d) ? d : { expanded: false, answers: {} } }
      function updateQuestionDraft(id, update) {
        setQuestionDrafts(function (prev) {
          var next = Object.assign({}, prev)
          var current = isObj(next[id]) ? next[id] : { expanded: false, answers: {} }
          next[id] = update(current)
          return next
        })
      }
      function toggleQuestionExpanded(id) { updateQuestionDraft(id, function (d) { return Object.assign({}, d, { expanded: !d.expanded }) }) }
      function questionAnswerOf(requestId, questionId) {
        var d = questionDraftOf(requestId)
        var answer = d.answers && isObj(d.answers[questionId]) ? d.answers[questionId] : null
        return answer ? { selected: Array.isArray(answer.selected) ? answer.selected : [], custom: typeof answer.custom === 'string' ? answer.custom : '' } : { selected: [], custom: '' }
      }
      function updateQuestionAnswer(id, questionId, update) {
        updateQuestionDraft(id, function (d) {
          var answers = Object.assign({}, d.answers)
          var current = isObj(answers[questionId]) ? answers[questionId] : { selected: [], custom: '' }
          answers[questionId] = update(current)
          return Object.assign({}, d, { answers: answers })
        })
      }
      function setQuestionSelection(request, question, label, checked) {
        updateQuestionAnswer(request.id, question.id, function (current) {
          var selected = Array.isArray(current.selected) ? current.selected.slice() : []
          if (question.multiSelect === true) {
            var at = selected.indexOf(label)
            if (checked && at < 0) selected.push(label)
            if (!checked && at >= 0) selected.splice(at, 1)
          } else {
            selected = checked ? [label] : []
          }
          return { selected: selected, custom: typeof current.custom === 'string' ? current.custom : '' }
        })
      }
      function setQuestionCustom(request, question, value) {
        updateQuestionAnswer(request.id, question.id, function (current) {
          return { selected: Array.isArray(current.selected) ? current.selected.slice() : [], custom: value }
        })
      }
      function questionCanSubmit(request) {
        var questions = Array.isArray(request.questions) ? request.questions : []
        for (var qi = 0; qi < questions.length; qi += 1) {
          var answer = questionAnswerOf(request.id, questions[qi].id)
          if (answer.selected.length > 0 || answer.custom.trim() !== '') return true
        }
        return false
      }
      function buildQuestionAnswers(request) {
        var questions = Array.isArray(request.questions) ? request.questions : []
        return questions.map(function (question) {
          var answer = questionAnswerOf(request.id, question.id)
          var custom = answer.custom.trim()
          return Object.assign({ id: question.id, selected: answer.selected.slice() }, custom !== '' ? { custom: custom } : {})
        })
      }
      function submit(itemsToSend, doneText, afterDone) {
        if (busy || itemsToSend.length === 0) return
        setBusy(true); setNotice(null)
        postJson(CONSENT_ANSWER_PATH, { items: itemsToSend }).then(function (body) {
          setBusy(false)
          var answered = Number(body.answered || 0)
          var delivered = Number(body.delivered || 0)
          var skipped = Number(body.skipped || 0)
          var closed = Number(body.closed || 0)
          var undelivered = Number(body.undelivered || 0)
          setNotice(doneText + '：已提交 ' + answered + ' 项，送达 ' + delivered + ' 项' + (closed > 0 ? '，关闭 ' + closed + ' 项' : '') + (skipped > 0 ? '，跳过 ' + skipped + ' 项' : '') + (undelivered > 0 ? '，未送达 ' + undelivered + ' 项（问题仍保留，可稍后重试）' : '') + '。')
          setDrafts({})
          if (typeof afterDone === 'function') afterDone()
          if (typeof props.refreshDecisions === 'function') props.refreshDecisions()
        }, function (error) { setBusy(false); setNotice(projectErrorText(error)) })
      }
      function submitOne(request) { var decision = drafts[request.id]; if (!decision) return; submit([{ id: request.id, kind: 'consent', decision: decision }], '已提交你的决定') }
      function closeOne(request) { submit([{ id: request.id, kind: 'consent', decision: 'close' }], '已关闭为不授权') }
      function submitAll() {
        var payload = []
        consentItems.forEach(function (request) { var decision = drafts[request.id]; if (decision === 'confirm' || decision === 'deny') payload.push({ id: request.id, kind: 'consent', decision: decision }) })
        submit(payload, '已提交选中的决定')
      }
      function submitQuestion(request) {
        if (!questionCanSubmit(request)) return
        submit([{ id: request.id, kind: 'question', answers: buildQuestionAnswers(request) }], '已提交回答', function () {
          setQuestionDrafts(function (prev) { var next = Object.assign({}, prev); delete next[request.id]; return next })
        })
      }
      function closeQuestion(request) {
        submit([{ id: request.id, kind: 'question', close: true }], '已关闭提问', function () {
          setQuestionDrafts(function (prev) { var next = Object.assign({}, prev); delete next[request.id]; return next })
        })
      }
      var questionItems = items.filter(function (request) { return request && request.kind === 'question' })
      var consentItems = items.filter(function (request) { return !request || request.kind !== 'question' })
      var selectedCount = consentItems.filter(function (request) { var d = drafts[request.id]; return d === 'confirm' || d === 'deny' }).length
      if (decisionSnapshot && decisionSnapshot.phase === 'loading') return h('div', { className: 'dsh-ui-panel', role: 'region', 'aria-label': '代办' }, h('div', { className: 'dsh-ui-panel-inner' }, h('h1', { className: 'dsh-ui-title' }, '代办'), h('div', { className: 'dsh-ui-status', role: 'status', 'aria-live': 'polite' }, '正在加载…')))
      return h('div', { className: 'dsh-ui-panel', 'data-dsh-ui': 'needs-you-panel', role: 'region', 'aria-label': '代办' },
        h('div', { className: 'dsh-ui-panel-inner' },
          h('div', { className: 'dsh-ui-header' }, h('div', null, h('h1', { className: 'dsh-ui-title' }, items.length > 0 ? '代办: ' + items.length : '代办')), h('div', { className: 'dsh-ui-actions' }, h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || selectedCount === 0, onClick: submitAll }, busy ? '正在提交…' : '全部提交（' + selectedCount + '）'), h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { if (typeof props.refreshDecisions === 'function') props.refreshDecisions() } }, '刷新'))),
          decisionSnapshot && decisionSnapshot.error ? h('div', { className: 'dsh-ui-alert', role: 'alert' }, '读取失败：' + decisionSnapshot.error) : null,
          notice ? h('div', { className: 'dsh-ui-notice', role: 'status', 'aria-live': 'polite' }, notice) : null,
          items.length === 0
            ? h('div', { key: 'empty', className: 'dsh-ui-empty', role: 'status' }, '暂无代办')
            : h('div', { key: 'decision-lists' },
                questionItems.length > 0 ? h(Section, { key: 'questions', title: '待回答', testid: 'maximinke-questions', count: questionItems.length },
                  questionItems.map(function (request) {
                    var draft = questionDraftOf(request.id)
                    var questions = Array.isArray(request.questions) ? request.questions : []
                    var first = questions[0] || {}
                    var expanded = draft.expanded === true
                    var sessionTitle = list && isObj(list) ? sessionTitleOf(list, request.sessionId, '') : ''
                    var row = h('div', { key: 'q-row-' + request.id, className: 'dsh-ui-row', 'data-dsh-ui': 'question-row', 'data-question-id': request.id },
                      h('div', { className: 'dsh-ui-row-main' },
                        h('div', { className: 'dsh-ui-row-title' }, first.header || '待回答', h(Tag, { tone: 'warning' }, '待回答'), questions.length > 1 ? h(Tag, { tone: 'outline' }, '共 ' + questions.length + ' 题') : null),
                        h('div', { className: 'dsh-ui-row-sub' }, first.question || ''),
                        h('div', { className: 'dsh-ui-row-meta dsh-ui-meta-line' }, h('span', null, sessionTitle || '会话'), request.workspace ? h('span', null, '工作区：' + request.workspace) : null, request.createdAt ? h('span', null, formatTime(request.createdAt)) : null)),
                      h('div', { className: 'dsh-ui-actions' },
                        h(Button, { type: 'button', variant: 'outline', size: 'sm', onClick: function () { toggleQuestionExpanded(request.id) } }, expanded ? '收起回答' : '展开回答'),
                        h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: function () { closeQuestion(request) } }, '关闭')))
                    var form = expanded ? h('div', { key: 'q-form-' + request.id, className: 'dsh-ui-question-form', 'data-dsh-ui': 'question-form', 'data-question-id': request.id },
                      questions.map(function (question, index) {
                        var answer = questionAnswerOf(request.id, question.id)
                        var inputId = 'ui-question-' + request.id + '-' + question.id + '-' + index
                        var options = Array.isArray(question.options) ? question.options : []
                        return h('div', { key: question.id || String(index), className: 'dsh-ui-question-block' },
                          h('div', { className: 'dsh-ui-question-title' }, question.header || '问题 ' + (index + 1)),
                          h('div', { className: 'dsh-ui-row-sub' }, question.question),
                          question.detail ? h('div', { className: 'dsh-ui-row-meta' }, question.detail) : null,
                          options.length > 0 ? h('div', { className: 'dsh-ui-table-wrap' },
                            h('table', { className: 'dsh-ui-table dsh-ui-question-table', 'aria-label': '方案对比：' + question.question },
                              h('thead', null, h('tr', null, h('th', { scope: 'col' }, '方案'), h('th', { scope: 'col' }, '收益'), h('th', { scope: 'col' }, '缺点'), h('th', { scope: 'col' }, '工作量'), h('th', { scope: 'col' }, '目标契合程度'))),
                              h('tbody', null, options.map(function (option) {
                                var checked = answer.selected.indexOf(option.label) >= 0
                                var label = option.description ? option.label + '（' + option.description + '）' : option.label
                                return h('tr', { key: option.label },
                                  h('td', null,
                                    h(Checkbox, { checked: checked, disabled: busy, label: label, onChange: function (next) { setQuestionSelection(request, question, option.label, next) } }),
                                    option.recommended === true ? h('div', { className: 'dsh-ui-row-meta' }, h(Tag, { tone: 'info' }, '推荐')) : null),
                                  h('td', null, option.benefits || '—'),
                                  h('td', null, option.drawbacks || '—'),
                                  h('td', null, option.effort || '—'),
                                  h('td', null, option.fit || '—'))
                              })))) : null,
                          h('div', { className: 'dsh-ui-field' },
                            h('label', { htmlFor: inputId }, '其他回答'),
                            h(Input, { id: inputId, value: answer.custom, disabled: busy, placeholder: '补充说明', 'aria-label': '其他回答：' + question.question, onChange: function (event) { setQuestionCustom(request, question, event.target.value) } })))
                      }),
                      h('div', { className: 'dsh-ui-actions', style: { marginTop: '8px' } },
                        h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || !questionCanSubmit(request), onClick: function () { submitQuestion(request) } }, '提交回答'))) : null
                    return h('div', { key: 'q-item-' + request.id, className: 'dsh-ui-question-item' }, row, form)
                  })) : null,
                consentItems.length > 0 ? h(Section, { key: 'consents', title: '待确认', testid: 'maximinke-consents', count: consentItems.length },
                  h('div', { className: 'dsh-ui-table-wrap' },
                    h('table', { className: 'dsh-ui-table', 'aria-label': '待确认' },
                      h('thead', null, h('tr', null, h('th', { scope: 'col' }, '来源会话'), h('th', { scope: 'col' }, '操作'), h('th', { scope: 'col' }, '对象'), h('th', { scope: 'col' }, '后果'), h('th', { scope: 'col' }, '你的选择'))),
                      h('tbody', null, consentItems.map(function (request) {
                        var sessionTitle = list && isObj(list) ? sessionTitleOf(list, request.sessionId, '') : ''
                        var draft = drafts[request.id] || ''
                        return h('tr', { key: request.id, 'data-dsh-ui': 'consent-row' },
                          h('td', null, h('div', { style: { fontWeight: 600 } }, sessionTitle || '会话'), request.reason ? h('div', { className: 'dsh-ui-row-meta' }, '原因：' + request.reason) : null, request.createdAt ? h('div', { className: 'dsh-ui-row-meta' }, formatTime(request.createdAt)) : null),
                          h('td', null, request.action),
                          h('td', null, request.target),
                          h('td', null, request.consequences),
                          h('td', null,
                            h('div', { className: 'dsh-ui-choice', role: 'group', 'aria-label': '选择对此操作的决定：' + request.action },
                              h(Checkbox, { checked: draft === 'confirm', onChange: function (next) { setDecision(request.id, next ? 'confirm' : '') }, label: '确认本次操作' }),
                              h(Checkbox, { checked: draft === 'deny', onChange: function (next) { setDecision(request.id, next ? 'deny' : '') }, label: '拒绝（不授权）' })),
                            h('div', { className: 'dsh-ui-actions', style: { marginTop: '6px' } },
                              h(Button, { type: 'button', variant: 'primary', size: 'sm', disabled: busy || (draft !== 'confirm' && draft !== 'deny'), onClick: function () { submitOne(request) } }, '提交这一项'),
                              h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy, onClick: function () { closeOne(request) } }, '关闭（不授权）'))))
                      }))))) : null),
          items.length > 1 ? h('div', { className: 'dsh-ui-actions', style: { marginTop: '10px' } }, h(Button, { type: 'button', variant: 'outline', size: 'sm', disabled: busy || selectedCount === 0, onClick: submitAll }, '全部提交已选择的项目')) : null))
    }

    function apply(ctx) {
      var disposers = []
      var pendingSubscriptions = []
      var sessionsService = ctx.sessions
      sessionsSnapshotProvider = function () { return sessionsService && sessionsService.list ? sessionsService.list.getSnapshot() : null }
      var sidebar = ctx.sidebarRight
      var sidebarTabs = ctx.sidebarRightTabs
      var layout = ctx.layout
      var commandUi = ctx.commandUi
      var uiWorkspace = ctx.uiWorkspace
      var contextMenus = ctx.contextMenus
      var workspacesService = ctx.workspaces
      var projectSource = createSource(emptyProjectSnapshot())
      var projectSettingsTargetSource = createSource('')
      var runtimeSource = createSource({ phase: 'loading', runtime: null, error: '' })
      var decisionSource = createSource({ phase: 'loading', items: [], error: '' })
      var runtimeStream = null
      var decisionStream = null
      var decisionLabelDispose = null
      var lastDecisionCount = -1

      disposers.push(mountStyle())

      function refreshProjectStateFromBody(body) { projectSource.set(normProjectSnapshot(body, projectSource.getSnapshot())) }
      function refreshSessionsAfterProjectChange() {
        if (sessionsService && typeof sessionsService.refresh === 'function') {
          try { return Promise.resolve(sessionsService.refresh()).catch(function () { return null }) } catch (error) { return Promise.resolve(null) }
        }
        return Promise.resolve(null)
      }
      function refreshRuntimeOnce() {
        return fetchJson(RUNTIME_PATH).then(function (body) { runtimeSource.set({ phase: 'ready', runtime: body, error: '' }); return body }, function (error) { runtimeSource.set({ phase: 'ready', runtime: runtimeSource.getSnapshot().runtime, error: projectErrorText(error) }); return null })
      }
      function ensureRuntimeStream() {
        refreshRuntimeOnce().catch(function () {})
        if (runtimeStream !== null || typeof EventSource === 'undefined') return
        try {
          runtimeStream = new EventSource(RUNTIME_STREAM_PATH)
          runtimeStream.addEventListener('runtime', function (event) { try { var body = JSON.parse(event.data); if (isObj(body)) runtimeSource.set({ phase: 'ready', runtime: body, error: '' }) } catch (error) { /* malformed frame ignored */ } })
        } catch (error) { runtimeStream = null; runtimeSource.set({ phase: 'ready', runtime: runtimeSource.getSnapshot().runtime, error: '后台状态订阅暂不可用' }) }
      }
      function stopRuntimeStream() { if (runtimeStream !== null) { try { runtimeStream.close() } catch (error) { /* ignore */ } ; runtimeStream = null } }
      function refreshDecisionsOnce() {
        return fetchJson(CONSENT_LIST_PATH).then(function (body) { var items = Array.isArray(body.decisions) ? body.decisions : []; decisionSource.set({ phase: 'ready', items: items, error: '' }); return body }, function (error) { decisionSource.set({ phase: 'ready', items: decisionSource.getSnapshot().items || [], error: projectErrorText(error) }); return null })
      }
      function ensureDecisionStream() {
        refreshDecisionsOnce().catch(function () {})
        if (decisionStream === null && typeof EventSource !== 'undefined') {
          try {
            decisionStream = new EventSource(CONSENT_STREAM_PATH)
            decisionStream.addEventListener('decisions', function (event) { try { var body = JSON.parse(event.data); if (isObj(body) && Array.isArray(body.decisions)) decisionSource.set({ phase: 'ready', items: body.decisions, error: '' }) } catch (error) { /* malformed frame ignored */ } })
          } catch (error) { decisionStream = null; decisionSource.set({ phase: 'ready', items: decisionSource.getSnapshot().items || [], error: '决定列表订阅暂不可用' }) }
        }
      }
      function stopDecisionStream() { if (decisionStream !== null) { try { decisionStream.close() } catch (error) { /* ignore */ } ; decisionStream = null } }
      function mountDecisionLabel(count) {
        if (count === lastDecisionCount) return
        lastDecisionCount = count
        if (decisionLabelDispose !== null) { try { decisionLabelDispose() } catch (error) { /* ignore */ } ; decisionLabelDispose = null }
        decisionLabelDispose = ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register({ name: 'sidebar.panellist', id: DECISIONS_PANEL_ID, order: 41, label: count > 0 ? '代办: ' + count : '代办' }, DecisionsIcon)
        })
      }
      function syncDecisionLabel() {
        var snap = decisionSource.getSnapshot()
        mountDecisionLabel(snap && Array.isArray(snap.items) ? snap.items.length : 0)
      }
      mountDecisionLabel(0)
      disposers.push(syncDecisionLabel)
      disposers.push(decisionSource.subscribe(syncDecisionLabel))
      ensureDecisionStream()
      disposers.push(stopDecisionStream)
      ensureRuntimeStream()
      disposers.push(stopRuntimeStream)

      var projectsInFlight = null
      function ensureProjectsLoaded() {
        var snapshot = projectSource.getSnapshot()
        if (snapshot.loaded) return Promise.resolve(snapshot)
        if (projectsInFlight) return projectsInFlight
        projectsInFlight = fetchJson(PROJECTS_PATH).then(function (body) { projectsInFlight = null; refreshProjectStateFromBody(body); return projectSource.getSnapshot() }, function (error) {
          projectsInFlight = null
          projectSource.set(Object.assign({}, projectSource.getSnapshot(), { phase: 'error', loaded: false, error: projectErrorText(error) }))
          throw error
        })
        return projectsInFlight
      }
      function runProjectSync(reason) {
        return postJson(PROJECT_SYNC_PATH, { reason: reason || 'sync' }).then(function (body) { refreshProjectStateFromBody(body); return refreshSessionsAfterProjectChange().then(function () { return body }) })
      }
      var syncInFlight = null
      var syncAgain = false
      function requestProjectSync(reason) {
        if (syncInFlight) { syncAgain = true; return syncInFlight }
        syncInFlight = runProjectSync(reason).then(function (result) { return result }, function (error) { return { ok: false, error: errorText(error) } }).then(function (result) {
          syncInFlight = null
          if (syncAgain) { syncAgain = false; return requestProjectSync('queued-change') }
          return result
        })
        return syncInFlight
      }
      function workspaceSnapshotSignature(snapshot) {
        if (!isObj(snapshot)) return ''
        var items = Array.isArray(snapshot.items) ? snapshot.items : []
        var parts = []
        for (var i = 0; i < items.length; i += 1) {
          var workspace = items[i]
          if (!isObj(workspace)) continue
          parts.push(String(workspace.workspaceId || workspace.id || '') + ':' + String(workspace.title || '') + ':' + String(workspace.path || ''))
        }
        var pinned = Array.isArray(snapshot.pinnedSessionIds) ? snapshot.pinnedSessionIds.join(',') : ''
        var archived = Array.isArray(snapshot.archivedSessionIds) ? snapshot.archivedSessionIds.join(',') : ''
        return String(snapshot.phase || '') + '|o=' + parts.join(',') + '|p=' + pinned + '|a=' + archived
      }
      var lastWorkspaceSignature = ''
      function onWorkspaceSnapshotChange() {
        var workspaceSnapshot = workspacesService && workspacesService.list ? workspacesService.list.getSnapshot() : null
        if (!isObj(workspaceSnapshot) || workspaceSnapshot.phase !== 'ready') return
        var signature = workspaceSnapshotSignature(workspaceSnapshot)
        if (signature === lastWorkspaceSignature) return
        lastWorkspaceSignature = signature
        requestProjectSync('workspace-list-sync')
      }
      if (workspacesService && workspacesService.list && typeof workspacesService.list.subscribe === 'function') {
        var unsubscribeWorkspaces = workspacesService.list.subscribe(onWorkspaceSnapshotChange)
        disposers.push(function () { try { unsubscribeWorkspaces() } catch (error) { /* ignore */ } })
        onWorkspaceSnapshotChange()
      }
      function retryProjectLoad() {
        projectSource.set(Object.assign({}, emptyProjectSnapshot(), { phase: 'loading' }))
        return ensureProjectsLoaded().then(function () { return requestProjectSync('manual-sync') }).then(function () { return { ok: true } }, function (error) { return { ok: false, message: projectErrorText(error) } })
      }
      function applyProjectAction(payload) {
        return postJson(PROJECT_ACTION_PATH, payload).then(function (body) { refreshProjectStateFromBody(body); return refreshSessionsAfterProjectChange().then(function () { return body }) })
      }
      function enableProjectBunny(workspaceId) { return applyProjectAction({ action: 'enable', workspaceId: workspaceId }) }
      function disableProjectBunny(workspaceId) { return applyProjectAction({ action: 'disable', workspaceId: workspaceId }) }
      function saveProjectSettings(workspaceId, patch) { return applyProjectAction({ action: 'settings', workspaceId: workspaceId, patch: patch }) }
      function linkProjectItem(workspaceId, item) { return applyProjectAction({ action: 'link-item', workspaceId: workspaceId, item: item }) }
      function unlinkProjectItem(workspaceId, item) { return applyProjectAction({ action: 'unlink-item', workspaceId: workspaceId, item: item }) }
      function openProjectSession(sessionId) {
        if (!sessionId) return { ok: false, message: '还没有可打开的内置 Bunny 会话。' }
        try { uiWorkspace.openSession(String(sessionId)); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } }
      }
      function openProjectBunny(workspaceId) {
        return enableProjectBunny(workspaceId).then(function (body) {
          var record = body && body.byId ? body.byId[workspaceId] : null
          var sessionId = record && record.sessionId ? record.sessionId : ''
          if (!sessionId) return { ok: false, message: '内置 Bunny 会话还没有创建成功，请稍后再试。' }
          return refreshSessionsAfterProjectChange().then(function () { try { uiWorkspace.openSession(String(sessionId)); return { ok: true, sessionId: sessionId } } catch (error) { return { ok: false, message: errorText(error) } } })
        })
      }
      function openProjectSettings(workspaceId) { try { projectSettingsTargetSource.set(String(workspaceId || '')); layout.selectPanel(PANEL_ID); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } }
      function closeProjectSettings() { projectSettingsTargetSource.set('') }
      function openHqPanel() { try { layout.selectPanel(PANEL_ID); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } }
      function openNeedsYouPanel() { try { layout.selectPanel(DECISIONS_PANEL_ID); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } }
      function isBunnyClientSession(sessionId) {
        var id = String(sessionId || '')
        if (id === '') return false
        var list = sessionsService && sessionsService.list ? sessionsService.list.getSnapshot() : null
        var summary = list && list.byId ? list.byId[id] : null
        if (isObj(summary)) {
          if (summary.origin === 'subagent') return false
          var preset = summary.projectionValues && summary.projectionValues.agentPreset
          if (String(preset || '') === PROJECT_BUNNY_PRESET) return true
        }
        var live = list && list.projectionsBySession ? list.projectionsBySession[id] : null
        if (isObj(live) && isObj(live.values) && String(live.values.agentPreset || '') === PROJECT_BUNNY_PRESET) return true
        return isObj(projectForSession(projectSource.getSnapshot(), id))
      }
      function openClearedSessionOutcome(result) {
        if (!result || result.kind !== 'success' || typeof result.text !== 'string') return null
        var payload = null
        try { payload = JSON.parse(result.text) } catch (error) { payload = null }
        var newSessionId = isObj(payload) && typeof payload.sessionId === 'string' ? payload.sessionId : ''
        if (newSessionId === '') return null
        return Promise.resolve()
          .then(function () { return refreshSessionsAfterProjectChange() })
          .then(function () { return fetchJson(PROJECTS_PATH).then(function (body) { refreshProjectStateFromBody(body) }, function () {}) })
          .then(function () {
            try { uiWorkspace.openSession(String(newSessionId)); return { ok: true, sessionId: newSessionId } } catch (error) { return { ok: false, message: errorText(error) } }
          })
          .catch(function (error) { return { ok: false, message: errorText(error) } })
      }
      function runClearCurrentSession(sessionId) {
        var id = String(sessionId || '')
        if (id === '') return
        var remote = ctx.remote
        if (!remote || !remote.commands || typeof remote.commands.execute !== 'function') return
        try {
          Promise.resolve(remote.commands.execute(id, '/' + CLEAR_COMMAND_NAME, [])).then(function (result) {
            if (!result || result.ok !== true || !result.value) return
            openClearedSessionOutcome(result.value.result)
          }, function () {})
        } catch (error) { /* admission feedback belongs to the official command surface */ }
      }
      function normalizeOutcome(value) { if (value && typeof value === 'object' && value.ok === false) return value; return { ok: true } }
      function ensureOnScreenSession(sessionId, action) {
        var target = String(sessionId)
        var mounted = sidebar.mounted
        if (mounted.getSnapshot() === target) { try { return Promise.resolve(normalizeOutcome(action())) } catch (error) { return Promise.resolve({ ok: false, message: errorText(error) }) } }
        return new Promise(function (resolve) {
          var done = false
          var unsubscribe = null
          function detach() { if (!unsubscribe) return; try { unsubscribe() } catch (error) { /* ignore */ } ; var index = pendingSubscriptions.indexOf(unsubscribe); if (index >= 0) pendingSubscriptions.splice(index, 1); unsubscribe = null }
          function finish(outcome) { if (done) return; done = true; detach(); resolve(normalizeOutcome(outcome)) }
          function attempt() { try { finish(action()) } catch (error) { finish({ ok: false, message: errorText(error) }) } }
          try { unsubscribe = mounted.subscribe(function () { if (mounted.getSnapshot() === target) attempt() }); pendingSubscriptions.push(unsubscribe) } catch (error) { resolve({ ok: false, message: errorText(error) }); return }
          try { uiWorkspace.openSession(target) } catch (error) { done = true; detach(); resolve({ ok: false, message: errorText(error) }); return }
          if (mounted.getSnapshot() === target) attempt()
        })
      }
      function openItemBrief(sourceSessionId, itemId) { return ensureOnScreenSession(sourceSessionId, function () { sidebar.openTab(BRIEF_TAB_KIND, { params: { itemId: itemId } }); return { ok: true } }) }
      function openTaskDetail(sourceSessionId, taskId) { return ensureOnScreenSession(sourceSessionId, function () { sidebar.openTab(TASK_TAB_KIND, { params: { taskId: taskId } }); return { ok: true } }) }
      function openLibraryTab(sourceSessionId, params) { return ensureOnScreenSession(sourceSessionId, function () { sidebar.openTab(LIBRARY_TAB_KIND, { params: params || {} }); return { ok: true } }) }
      function openWaitsTab(sourceSessionId, params) {
        var sid = String(sourceSessionId || '')
        if (sid === '') { try { var mountedId = sidebar.mounted.getSnapshot(); if (mountedId) sid = String(mountedId) } catch (error) { /* unavailable */ } }
        if (sid === '') { try { var snapshot = sessionsService && sessionsService.list ? sessionsService.list.getSnapshot() : null; var ids = Array.isArray(snapshot && snapshot.ids) ? snapshot.ids : []; if (ids.length > 0) sid = String(ids[0]) } catch (error) { /* unavailable */ } }
        if (sid === '') return { ok: false, message: '没有可用的会话打开等待台。' }
        return ensureOnScreenSession(sid, function () { sidebar.openTab(WAITS_TAB_KIND, { params: params || {} }); return { ok: true } })
      }
      function openTaskSession(sessionId) { if (!sessionId) return { ok: false, message: '任务还没有打开会话。' }; try { uiWorkspace.openSession(String(sessionId)); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } }
      function subagentAddressFor(childSessionId) { try { if (sessionsService && typeof sessionsService.subagentAddress === 'function') return sessionsService.subagentAddress(childSessionId) || null } catch (error) { return null } ; return null }
      function taskChatAddressFor(childSessionId) { var address = childSessionId ? subagentAddressFor(childSessionId) : null; return address ? canonicalSubagentChatAddress(address) : null }
      function openTaskChat(taskSessionId) {
        var address = taskSessionId ? subagentAddressFor(taskSessionId) : null
        if (!address) return { ok: false, message: '暂时无法打开这个任务的右侧聊天。' }
        var chatAddress = canonicalSubagentChatAddress(address)
        if (!chatAddress) return { ok: false, message: '暂时无法打开这个任务的右侧聊天。' }
        var parentId = typeof address.parentSessionId === 'string' ? address.parentSessionId : ''
        var openAside = function () { sidebar.openResource(chatAddress, { kind: 'subagentchat', preferNewPane: true }); return { ok: true } }
        if (parentId === '') {
          try { return openAside() } catch (error) { return { ok: false, message: errorText(error) } }
        }
        return ensureOnScreenSession(parentId, openAside)
      }
      function openDeliverablePreview(entry) {
        var raw = entry && entry.entry ? entry.entry : entry
        var path = raw && raw.path ? raw.path : (entry && entry.path ? entry.path : '')
        if (!path) return { ok: false, message: '这个交付物没有可预览的文件。' }
        var sourceSessionId = (entry && entry.sourceSessionId) || (raw && raw.sourceSessionId) || (entry && entry.sourceTaskSessionId) || (raw && raw.sourceTaskSessionId)
        var readSessionId = (entry && entry.sourceTaskSessionId) || (raw && raw.sourceTaskSessionId) || sourceSessionId
        if (!sourceSessionId || !readSessionId) return { ok: false, message: '这个交付物缺少来源会话，无法预览。' }
        var cwd = (entry && entry.workspacePath) || (raw && raw.workspacePath) || (raw && raw.sourceCwd) || (entry && entry.sourceCwd) || ''
        var address = fileAddressFor(readSessionId, cwd, path)
        return ensureOnScreenSession(sourceSessionId, function () {
          var tabs = ctx.get ? ctx.get('sidebarRightTabs') : sidebarTabs
          var kind = tabs && typeof tabs.get === 'function' && tabs.get('text') ? 'text' : undefined
          sidebar.openResource(address, kind ? { kind: kind } : {})
          return { ok: true }
        })
      }
      function openDeliverableSource(entry) {
        var raw = entry && entry.entry ? entry.entry : entry
        var sourceSessionId = (entry && (entry.sourceTaskSessionId || entry.sourceSessionId)) || (raw && (raw.sourceTaskSessionId || raw.sourceSessionId))
        if (!sourceSessionId) return { ok: false, message: '这个交付物缺少来源会话。' }
        return openTaskSession(sourceSessionId)
      }
      function retryDataLoad(sessionIds) {
        var calls = []
        try {
          if (sessionsService && typeof sessionsService.refreshProjections === 'function') { for (var i = 0; i < (sessionIds || []).length; i += 1) { try { calls.push(Promise.resolve(sessionsService.refreshProjections(sessionIds[i]))) } catch (error) { /* continue */ } } }
          if (sessionsService && typeof sessionsService.refresh === 'function') { try { calls.push(Promise.resolve(sessionsService.refresh())) } catch (error) { /* continue */ } }
        } catch (error) { return Promise.resolve({ ok: false, message: errorText(error) }) }
        return Promise.all(calls).then(function () { return { ok: true } }, function (error) { return { ok: false, message: errorText(error) } })
      }

      var globalActions = {
        openHqPanel: openHqPanel,
        openNeedsYouPanel: openNeedsYouPanel,
        openItemBrief: openItemBrief,
        openTaskDetail: openTaskDetail,
        openLibraryTab: openLibraryTab,
        openWaitsTab: openWaitsTab,
        openTaskSession: openTaskSession,
        openTaskChat: openTaskChat,
        openDeliverablePreview: openDeliverablePreview,
        openDeliverableSource: openDeliverableSource,
        openSourceSession: openTaskSession,
        retryDataLoad: retryDataLoad,
        taskChatAddressFor: taskChatAddressFor,
        enableProjectBunny: enableProjectBunny,
        disableProjectBunny: disableProjectBunny,
        saveProjectSettings: saveProjectSettings,
        linkProjectItem: linkProjectItem,
        unlinkProjectItem: unlinkProjectItem,
        openProjectSession: openProjectSession,
        openProjectBunny: openProjectBunny,
        openProjectSettings: openProjectSettings,
        closeProjectSettings: closeProjectSettings,
        retryProjectLoad: retryProjectLoad,
        refreshRuntime: refreshRuntimeOnce,
        refreshDecisions: refreshDecisionsOnce,
      }

      disposers.push(ctx.slots.inject('sidebar.panellist', function () { return ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 40, label: 'maximinke' }, MaximinkeIcon) }))
      disposers.push(ctx.slots.inject('main', function () { return ctx.slots.register({ name: 'main', key: PANEL_ID, inject: function () { return Object.assign({}, globalActions, { hooks: { projectState: projectSource, projectSettingsTarget: projectSettingsTargetSource, runtimeState: runtimeSource, decisionState: decisionSource } }) } }, MaximinkePanel) }))
      disposers.push(ctx.slots.inject('main', function () { return ctx.slots.register({ name: 'main', key: DECISIONS_PANEL_ID, inject: function () { return Object.assign({}, globalActions, { hooks: { decisionState: decisionSource } }) } }, NeedsYouPanel) }))
      disposers.push(ctx.slots.inject('sidebar.session.row.leading', function () { return ctx.slots.register({ name: 'sidebar.session.row.leading', id: 'ui-row-badge', order: 40, inject: function () { return { hooks: { projectState: projectSource } } } }, RowBadge) }))
      disposers.push(ctx.slots.inject('sidebar.session.row.trailing', function () { return ctx.slots.register({ name: 'sidebar.session.row.trailing', id: 'ui-row-badge-trailing', order: 45, inject: function () { return { hooks: { projectState: projectSource } } } }, RowTrailingBadge) }))
      disposers.push(ctx.slots.inject('sidebar.session.row.hover', function () { return ctx.slots.register({ name: 'sidebar.session.row.hover', id: 'ui-row-hover', order: 40, inject: function () { return { hooks: { projectState: projectSource } } } }, RowHover) }))
      /* Built-in Bunny rows stay bare: only the native session row and its non-cancellable pin. No extra leading icon, status tag, or hover copy. */
      disposers.push(ctx.slots.inject('conversation.session.header.utilities', function () { return ctx.slots.register({ name: 'conversation.session.header.utilities', id: 'ui-context-label', order: 40 }, ContextLabel) }))
      disposers.push(ctx.slots.inject('conversation.chat.turnTail', function () {
        return ctx.slots.register({
          name: 'conversation.chat.turnTail', id: 'ui-turn-tail', order: 80,
          inject: function (sessionId) {
            return {
              openHqPanel: openHqPanel,
              openLibraryForCurrent: function () { return openLibraryTab(sessionId, {}) },
              openItemBrief: function (itemId) { try { sidebar.openTab(BRIEF_TAB_KIND, { params: { itemId: itemId } }); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } },
              openTaskDetail: function (taskId) { try { sidebar.openTab(TASK_TAB_KIND, { params: { taskId: taskId } }); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } },
              openWaitsTab: function (params) { try { sidebar.openTab(WAITS_TAB_KIND, { params: params || {} }); return { ok: true } } catch (error) { return { ok: false, message: errorText(error) } } },
              openTaskSession: openTaskSession, openTaskChat: openTaskChat, taskChatAddressFor: taskChatAddressFor,
            }
          },
        }, TurnTail)
      }))

      disposers.push(sidebarTabs.register({ id: BRIEF_TAB_ID, kind: BRIEF_TAB_KIND, priority: 'extension', title: function () { return '事项简报' }, guide: [{ id: 'ui-brief', order: 40, title: function () { return '事项简报' }, description: function () { return '查看事项简报与相关任务' } }] }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: BRIEF_TAB_ID, inject: function () { return Object.assign({}, globalActions, { hooks: { projectState: projectSource } }) } }, BriefTab) }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: BRIEF_TAB_ID }, BriefTitle) }))
      disposers.push(sidebarTabs.register({ id: TASK_TAB_ID, kind: TASK_TAB_KIND, priority: 'extension', title: function () { return '任务详情' }, guide: [{ id: 'ui-task', order: 41, title: function () { return '任务详情' }, description: function () { return '查看任务状态、打开任务会话或补充说明' } }] }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TASK_TAB_ID, inject: function () { return Object.assign({}, globalActions, { hooks: { projectState: projectSource } }) } }, TaskTab) }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TASK_TAB_ID }, TaskTitle) }))
      disposers.push(sidebarTabs.register({ id: LIBRARY_TAB_ID, kind: LIBRARY_TAB_KIND, priority: 'extension', title: function () { return '交付物' }, guide: [{ id: 'ui-library', order: 42, title: function () { return '交付物' }, description: function () { return '查看交付物与证据' } }] }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: LIBRARY_TAB_ID, inject: function () { return globalActions } }, LibraryTab) }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: LIBRARY_TAB_ID }, LibraryTitle) }))
      disposers.push(sidebarTabs.register({ id: WAITS_TAB_ID, kind: WAITS_TAB_KIND, priority: 'extension', title: function () { return '等待台' }, guide: [{ id: 'ui-waits', order: 43, title: function () { return '等待台' }, description: function () { return '查看正在等待的任务与后台任务' } }] }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: WAITS_TAB_ID, inject: function () { return Object.assign({}, globalActions, { hooks: { runtimeState: runtimeSource } }) } }, WaitsTab) }))
      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', function () { return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: WAITS_TAB_ID }, WaitsTitle) }))


      // Official dsh Web Session panel activities: surface Bunny task states
      // (running, waiting for user, done/failed/canceled) and async wait/wake
      // state from the existing wire projections rather than hiding them only
      // inside maximinke panels. No polling: observations subscribe to the
      // official client sessions snapshot.
      var taskActions = new Map()
      var taskStopHandlers = new Map()
      var asyncActions = new Map()
      function observeProjectionItems(sessionId, buildItems) {
        var cachedValues = null
        var cachedItems = []
        return {
          getSnapshot: function () {
            var list = sessionsService && sessionsService.list ? sessionsService.list.getSnapshot() : null
            var projections = list && list.projectionsBySession ? list.projectionsBySession : {}
            var snap = projections[sessionId]
            var values = snap && isObj(snap.values) ? snap.values : null
            if (values === cachedValues) return cachedItems
            cachedValues = values
            cachedItems = values ? buildItems(list, values) : []
            return cachedItems
          },
          subscribe: function (listener) {
            if (sessionsService && sessionsService.list && typeof sessionsService.list.subscribe === 'function') return sessionsService.list.subscribe(listener)
            return function () {}
          },
        }
      }
      function taskActivityItems(rootSessionId, values) {
        var state = isObj(values[PROJECTION_KEY]) ? values[PROJECTION_KEY] : null
        if (!state) return []
        var order = Array.isArray(state.assignmentOrder) ? state.assignmentOrder : []
        var items = []
        for (var i = 0; i < order.length; i += 1) {
          var task = state.assignments ? state.assignments[order[i]] : null
          if (!isObj(task)) continue
          var id = String(task.assignmentId || order[i] || '')
          if (id === '') continue
          var status = String(task.status || '')
          var mapped = 'inactive'
          if (status === 'queued') mapped = 'waiting'
          else if (status === 'running') mapped = 'running'
          else if (status === 'waiting_approval' || status === 'waiting_answer' || status === 'blocked' || status === 'review') mapped = 'attention'
          else if (status === 'done') mapped = 'done'
          else if (status === 'failed') mapped = 'failed'
          else if (status === 'cancelled' || status === 'stopped') mapped = 'canceled'
          var terminal = status === 'done' || status === 'failed' || status === 'cancelled' || status === 'stopped'
          var title = typeof task.title === 'string' && task.title !== '' ? task.title : '未命名任务'
          var time = Number(task.updatedAt || task.finishedAt || task.startedAt || task.queuedAt) || undefined
          var actionKey = 'task|' + rootSessionId + '|' + id + '|' + String(task.sessionId || '')
          var action = taskActions.get(actionKey)
          if (action === undefined) {
            var taskSessionId = typeof task.sessionId === 'string' ? task.sessionId : ''
            var taskId = id
            action = {
              kind: 'goto',
              onClick: function () {
                if (taskSessionId !== '') { openTaskSession(taskSessionId); return }
                openTaskDetail(rootSessionId, taskId)
              },
            }
            taskActions.set(actionKey, action)
          }
          var onStop
          if (!terminal) {
            var stop = taskStopHandlers.get(actionKey)
            if (stop === undefined) {
              var stopSessionId = rootSessionId
              var stopAssignmentId = id
              stop = function () {
                return postJson(TASK_STOP_PATH, { sessionId: stopSessionId, assignmentId: stopAssignmentId, reason: '用户停止任务' }).then(function (body) {
                  return !!(body && body.ok !== false)
                }, function () { return false })
              }
              taskStopHandlers.set(actionKey, stop)
            }
            onStop = stop
          }
          var details = { title: title, statusText: statusLabel(status) }
          var itemTitle = ''
          if (isObj(task) && state.items && isObj(state.items[task.itemId]) && typeof state.items[task.itemId].title === 'string') itemTitle = state.items[task.itemId].title
          if (itemTitle !== '') details.description = ['所属事项：' + itemTitle]
          items.push({
            id: 'task-' + id,
            status: mapped,
            text: title,
            time: time,
            weight: terminal ? 0 : undefined,
            action: action,
            onStop: onStop,
            details: details,
          })
        }
        return items
      }
      function asyncActivityItems(rootSessionId, values) {
        var items = []
        var uiState = isObj(values[PROJECTION_KEY]) ? values[PROJECTION_KEY] : null
        var waitRows = waitEntriesOf(uiState)
        for (var i = 0; i < waitRows.length; i += 1) {
          var entry = waitRows[i]
          if (!isObj(entry) || entry.state !== 'waiting') continue
          var kind = typeof entry.kind === 'string' && entry.kind !== '' ? entry.kind : 'unknown'
          var reason = typeof entry.reason === 'string' && entry.reason !== '' ? entry.reason : ''
          var text = waitKindLabel(kind) + (reason !== '' ? '：' + reason : '')
          var actionKey = 'wait-open|' + rootSessionId
          var action = asyncActions.get(actionKey)
          if (action === undefined) {
            action = { kind: 'goto', onClick: function () { openWaitsTab(rootSessionId, {}) } }
            asyncActions.set(actionKey, action)
          }
          var details = { title: text, statusText: '等待中', description: [reason !== '' ? '原因：' + reason : '等待 ' + waitKindLabel(kind)] }
          items.push({
            id: 'wait-' + String(entry.callId || i),
            status: kind === 'approval' || kind === 'question' ? 'attention' : 'waiting',
            text: text,
            time: Number(entry.startedAt) || undefined,
            action: action,
            details: details,
          })
        }
        var asyncState = isObj(values['async']) ? values['async'] : null
        var records = asyncState && Array.isArray(asyncState.wakeRecords) ? asyncState.wakeRecords : []
        var recent = records.slice(Math.max(0, records.length - 3))
        for (var j = 0; j < recent.length; j += 1) {
          var record = recent[j]
          if (!isObj(record)) continue
          var outcome = String(record.outcome || '')
          var reasonText = wakeReasonText(record.reason)
          var outcomeText = wakeOutcomeText(outcome)
          items.push({
            id: 'wake-' + String(record.seq !== undefined ? record.seq : j),
            status: wakeOutcomeStatus(outcome),
            text: outcomeText + '：' + reasonText,
            time: Number(record.at) || undefined,
            weight: 0,
            details: { title: outcomeText + '：' + reasonText, statusText: outcomeText, description: ['来源：' + reasonText] },
          })
        }
        return items
      }
      var taskActivity = {
        id: 'ui-tasks',
        order: 240,
        title: function () { return '项目任务' },
        observe: function (sessionId) {
          var rootId = String(sessionId)
          return observeProjectionItems(rootId, function (_list, values) { return taskActivityItems(rootId, values) })
        },
      }
      var asyncActivity = {
        id: 'ui-async',
        order: 310,
        title: function () { return '异步等待' },
        observe: function (sessionId) {
          var rootId = String(sessionId)
          return observeProjectionItems(rootId, function (_list, values) { return asyncActivityItems(rootId, values) })
        },
      }
      if (typeof ctx.inject === 'function') {
        ctx.inject(['sessionPanelActivities'], function (scope) {
          var activities = scope && scope.sessionPanelActivities ? scope.sessionPanelActivities : (scope && typeof scope.get === 'function' ? scope.get('sessionPanelActivities') : null)
          if (!activities || typeof activities.register !== 'function') return
          var taskOff = activities.register(taskActivity)
          var asyncOff = activities.register(asyncActivity)
          var offAll = function () {
            try { taskOff() } catch (error) { /* ignore */ }
            try { asyncOff() } catch (error) { /* ignore */ }
          }
          if (scope && typeof scope.effect === 'function') scope.effect(function () { return offAll }, 'dsh-ui: session panel activities')
          else disposers.push(offAll)
        })
      }
      disposers.push(ctx.slots.inject('conversation.session.panel.activity.icon', function () { return ctx.slots.register({ name: 'conversation.session.panel.activity.icon', key: 'ui-tasks' }, TaskActivityIcon) }))
      disposers.push(ctx.slots.inject('conversation.session.panel.activity.icon', function () { return ctx.slots.register({ name: 'conversation.session.panel.activity.icon', key: 'ui-async' }, AsyncActivityIcon) }))
      var taskRowActions = { openTaskAside: function (sessionId) { openTaskChat(sessionId) } }
      disposers.push(ctx.slots.inject('conversation.session.panel.activity.item.actions', function () {
        return ctx.slots.register({
          name: 'conversation.session.panel.activity.item.actions',
          key: 'ui-tasks',
          inject: function () { return taskRowActions },
        }, TaskActivityRowActions)
      }))

      if (contextMenus && typeof contextMenus.register === 'function') {
        disposers.push(contextMenus.register({
          id: 'ui.project-bunny.workspace', target: PROJECT_WORKSPACE_TARGET, order: 210,
          observe: function () { return [projectSource] },
          resolve: function (target) {
            return ensureProjectsLoaded().then(function (snapshot) {
              var workspaceId = String(target && (target.workspaceId || target.id) || '')
              if (workspaceId === '') return []
              var record = snapshot && snapshot.byId ? snapshot.byId[workspaceId] : null
              var enabled = !isObj(record) || record.enabled !== false
              var actions = []
              if (enabled) {
                actions.push({ id: 'ui.project-bunny-open', label: '打开内置 Bunny', failureLabel: '打开内置 Bunny 失败', run: function () { return openProjectBunny(workspaceId).then(function (result) { if (contextMenus && typeof contextMenus.notify === 'function' && result && result.ok !== false) contextMenus.notify('已打开内置 Bunny', true); return result }) } })
                actions.push({ id: 'ui.project-bunny-disable', label: '停用内置 Bunny', failureLabel: '停用内置 Bunny 失败', run: function () { return disableProjectBunny(workspaceId).then(function (body) { if (contextMenus && typeof contextMenus.notify === 'function') contextMenus.notify('已停用内置 Bunny（保留会话与数据）', true); return body }) } })
              } else {
                actions.push({ id: 'ui.project-bunny-enable', label: '重新启用内置 Bunny', failureLabel: '重新启用内置 Bunny 失败', run: function () { return openProjectBunny(workspaceId).then(function (result) { if (contextMenus && typeof contextMenus.notify === 'function' && result && result.ok !== false) contextMenus.notify('已重新启用内置 Bunny', true); return result }) } })
              }
              actions.push({ id: 'ui.project-settings', label: '项目设置', failureLabel: '打开项目设置失败', run: function () { openProjectSettings(workspaceId); return Promise.resolve() } })
              return actions
            })
          },
        }))
      }

      ensureProjectsLoaded().then(function () { return requestProjectSync('project-open') }).catch(function () {})

      disposers.push(commandUi.decorate({ name: 'bunny', available: function () { return true }, ui: { kind: 'action', run: function () { openHqPanel() } } }))
      disposers.push(commandUi.decorate({
        name: CLEAR_COMMAND_NAME,
        available: function (session) { return isBunnyClientSession(session && session.sessionId) },
        ui: { kind: 'action', run: function (session) { runClearCurrentSession(session && session.sessionId) } },
      }))
      if (typeof ctx.on === 'function') {
        var offClearExecuted = ctx.on('command/executed', function (sessionId, name, result) {
          if (name === CLEAR_COMMAND_NAME) openClearedSessionOutcome(result)
        })
        if (typeof offClearExecuted === 'function') disposers.push(offClearExecuted)
      }

      function collectCurrent() { var list = sessionsService && sessionsService.list ? sessionsService.list.getSnapshot() : null; var collected = collectSources(list); return { list: list, sources: collected.sources, errors: collected.errors } }
      function findDeliverableInCurrent(sessionId, deliverableId) { var current = collectCurrent(); var agg = aggregateFromSources(current.sources, current.list, []); for (var i = 0; i < agg.deliverables.length; i += 1) { var entry = agg.deliverables[i]; if (entry.sourceSessionId === sessionId && entry.entry.deliverableId === deliverableId) return entry } return null }

      disposers.push(commandUi.decorate({
        name: 'space', available: function () { return true },
        ui: {
          kind: 'popupSelect',
          searchLabels: function () { return { placeholder: '搜索工作区或事项', empty: '还没有工作区或事项', noResults: '没有匹配的项目或事项' } },
          options: async function () {
            var current = collectCurrent(); var agg = aggregateFromSources(current.sources, current.list, []); var rows = []
            for (var s = 0; s < agg.spaces.length; s += 1) { var sp = agg.spaces[s]; rows.push({ id: makeOptionId('space', sp.sourceSessionId, sp.space.spaceId), label: sp.space.name || '项目空间', detail: '工作区：' + (sp.workspaceTitle || '未关联工作区') + '，来源：' + sp.sourceTitle, group: { name: 'spaces', label: '工作区与空间' } }) }
            for (var i = 0; i < agg.items.length; i += 1) { var it = agg.items[i]; rows.push({ id: makeOptionId('item', it.sourceSessionId, it.item.itemId), label: it.item.title, detail: '事项，' + statusLabel(it.item.status) + '，工作区：' + (it.workspaceTitle || '未关联工作区') + '，空间：' + it.spaceName, group: { name: 'items', label: '事项与简报' } }) }
            return rows.slice(0, 200)
          },
          onSelect: function (option) { var parsed = parseOptionId(option && option.id); if (!parsed) return; if (parsed.kind === 'space') { openHqPanel(); return } if (parsed.kind === 'item') { var result = openItemBrief(parsed.first, parsed.second); if (result && result.catch) result.catch(function () {}) } },
        },
      }))
      disposers.push(commandUi.decorate({
        name: 'library', available: function () { return true },
        ui: {
          kind: 'popupSelect',
          searchLabels: function () { return { placeholder: '搜索交付物或证据', empty: '还没有交付物或证据', noResults: '没有匹配的交付物' } },
          options: async function () {
            var current = collectCurrent(); var agg = aggregateFromSources(current.sources, current.list, []); var rows = []
            if (current.sources.length > 0) { var firstSession = current.sources[0].sessionId; if (firstSession) rows.push({ id: makeOptionId('open-library', firstSession, 'all'), label: '打开交付物', detail: '查看全部交付物与证据', group: { name: 'library', label: '交付物' } }) }
            for (var i = 0; i < agg.deliverables.length; i += 1) { var entry = agg.deliverables[i]; rows.push({ id: makeOptionId('entry', entry.sourceSessionId, entry.entry.deliverableId), label: entry.entry.title, detail: roleLabel(entry.entry.role) + '，' + (entry.entry.path || '无文件路径') + '，来源：' + entry.sourceTitle, badge: roleLabel(entry.entry.role), group: entry.entry.role === 'deliverable' ? { name: 'deliverables', label: '交付物' } : { name: 'evidence', label: '证据' } }) }
            return rows.slice(0, 200)
          },
          onSelect: function (option) {
            var parsed = parseOptionId(option && option.id); if (!parsed) return
            if (parsed.kind === 'open-library') { var result = openLibraryTab(parsed.first, {}); if (result && result.catch) result.catch(function () {}) ; return }
            if (parsed.kind === 'entry') { var entry = findDeliverableInCurrent(parsed.first, parsed.second); if (!entry) return; if (entry.entry.path) { var preview = openDeliverablePreview(entry); if (preview && preview.catch) preview.catch(function () {}) } else { var opened = openLibraryTab(entry.sourceSessionId, {}); if (opened && opened.catch) opened.catch(function () {}) } }
          },
        },
      }))
      disposers.push(commandUi.decorate({
        name: 'tasks', available: function () { return true },
        ui: {
          kind: 'popupSelect',
          searchLabels: function () { return { placeholder: '搜索任务', empty: '还没有任务', noResults: '没有匹配的任务' } },
          options: async function () {
            var current = collectCurrent(); var agg = aggregateFromSources(current.sources, current.list, []); var rows = []
            function groupForStatus(status) { if (NEEDS_YOU.indexOf(status) >= 0) return { name: 'needs-you', label: '等你处理' }; if (WAITING.indexOf(status) >= 0) return { name: 'waiting', label: '等待中' }; return { name: 'other', label: '其他任务' } }
            for (var i = 0; i < agg.tasks.length; i += 1) { var task = agg.tasks[i]; var assignment = task.assignment; rows.push({ id: makeOptionId('task-detail', task.sourceSessionId, assignment.assignmentId), label: assignment.title, detail: statusLabel(assignment.status) + '，事项：' + task.itemTitle + '，工作区：' + (task.workspaceTitle || '未关联工作区'), group: groupForStatus(assignment.status) }) }
            for (var j = 0; j < agg.tasks.length; j += 1) { var direct = agg.tasks[j]; if (!direct.assignment.sessionId) continue; rows.push({ id: makeOptionId('task-session', direct.assignment.sessionId, direct.sourceSessionId), label: '打开任务：' + direct.assignment.title, detail: '直达任务会话，' + statusLabel(direct.assignment.status), group: { name: 'direct', label: '任务会话' } }) }
            return rows.slice(0, 200)
          },
          onSelect: function (option) { var parsed = parseOptionId(option && option.id); if (!parsed) return; if (parsed.kind === 'task-detail') { var result = openTaskDetail(parsed.first, parsed.second); if (result && result.catch) result.catch(function () {}) ; return } if (parsed.kind === 'task-session') openTaskSession(parsed.first) },
        },
      }))

      return function dispose() {
        for (var i = pendingSubscriptions.length - 1; i >= 0; i -= 1) { try { pendingSubscriptions[i]() } catch (error) { /* ignore */ } }
        pendingSubscriptions.length = 0
        if (decisionLabelDispose !== null) { try { decisionLabelDispose() } catch (error) { /* ignore */ } ; decisionLabelDispose = null }
        for (var index = disposers.length - 1; index >= 0; index -= 1) {
          var disposer = disposers[index]
          if (typeof disposer === 'function') { try { disposer() } catch (error) { /* withdrawal must not block other withdrawals */ } }
        }
        disposers.length = 0
      }
    }

    var module = { exports: {} }
    module.exports.name = NAME
    module.exports.inject = inject
    module.exports.apply = apply
    module.exports.PANEL_ID = PANEL_ID
    module.exports.DECISIONS_PANEL_ID = DECISIONS_PANEL_ID
    module.exports.BRIEF_TAB_KIND = BRIEF_TAB_KIND
    module.exports.TASK_TAB_KIND = TASK_TAB_KIND
    module.exports.LIBRARY_TAB_KIND = LIBRARY_TAB_KIND
    module.exports.WAITS_TAB_KIND = WAITS_TAB_KIND
    module.exports.PROJECTION_KEY = PROJECTION_KEY
    return module.exports
  },
})
