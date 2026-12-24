/**
 * dsh-plugin-ui-spike - Step 7 U0 spike browser half.
 *
 * Hand-written lazy CommonJS bundle in the same form as existing out-of-tree
 * dsh client plugins: window.__ModuleLoader__.load registers the factory; the
 * factory materializes an ordinary Cordis plugin (name / inject / apply).
 *
 * Contributions (all reversible through the returned disposer):
 * - sidebar.panellist icon + main panel (UI Spike panel)
 * - sidebarRightTabs type + sidebar.right.pane.tab body/title (UI Spike tab)
 * - sidebar.session.row.leading badge (reads wire projection summary)
 * - contextMenus workspace action (calls the Host echo route)
 * - commandUi action (/ui-spike-panel) switching to the spike panel
 * - conversation.chat.turnTail badge with Host command + right-tab openers
 * - reads the `ui.spike` Session Projection wire value via useProjection
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-ui-spike',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const NAME = 'dsh-plugin-ui-spike'
    const PANEL_ID = 'ui-spike'
    const TAB_ID = NAME + '/tab'
    const TAB_KIND = 'uiSpike'
    const PROJECTION_KEY = 'ui.spike'
    const ECHO_PATH = '/api/ui-spike/echo'
    const inject = ['slots', 'sessions', 'sidebarRight', 'sidebarRightTabs', 'contextMenus', 'commandUi', 'remote', 'remote:commands', 'layout']

    const STYLE = [
      '.dsh-ui-spike-badge{display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;border-radius:4px;font-size:10px;font-weight:600;color:var(--dsw-alias-brand-primary);border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-spike-panel{padding:18px 22px;height:100%;overflow:auto;font-size:13px;color:var(--dsw-alias-label-primary);}',
      '.dsh-ui-spike-panel h1{font-size:16px;margin:0 0 4px;}',
      '.dsh-ui-spike-muted{color:var(--dsw-alias-label-tertiary);font-size:12px;}',
      '.dsh-ui-spike-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;}',
      '.dsh-ui-spike-button{padding:6px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;cursor:pointer;}',
      '.dsh-ui-spike-button:hover{border-color:var(--dsw-alias-border-l2);}',
      '.dsh-ui-spike-card{border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:12px 14px;margin-top:12px;background:var(--dsw-alias-bg-layer-1);}',
      '.dsh-ui-spike-pill{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);font-size:11px;color:var(--dsw-alias-label-secondary);}',
      '.dsh-ui-spike-tail{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px;}',
      '.dsh-ui-spike-error{color:var(--dsw-alias-label-error);}',
    ].join('')

    function mountStyle() {
      if (typeof document === 'undefined' || !document.head) return () => {}
      let style = document.getElementById('dsh-ui-spike-style')
      const created = style === null
      if (style === null) {
        style = document.createElement('style')
        style.id = 'dsh-ui-spike-style'
        document.head.appendChild(style)
      }
      style.textContent = STYLE
      return () => {
        if (created) style.remove()
      }
    }

    async function hostEcho(payload) {
      const response = await fetch(ECHO_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const text = await response.text()
      let body = null
      try { body = JSON.parse(text) } catch { body = null }
      if (!response.ok || body === null || body.ok !== true) {
        throw new Error('host echo failed: HTTP ' + response.status + ' ' + text.slice(0, 200))
      }
      return body
    }

    function SpikeIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'data-ui-spike': 'panel-icon' },
        h('path', { d: 'M4 17V7l4 6 4-6v10' }),
        h('path', { d: 'M16 7v10h4' }),
      )
    }

    function projectionCountOf(list, sessionId) {
      const view = list?.projectionsBySession?.[sessionId]?.values?.[PROJECTION_KEY]
      return view !== undefined && typeof view.count === 'number' ? view.count : null
    }

    function SpikePanel(props) {
      const list = props.useSessions(state => state)
      const [echoResult, setEchoResult] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const ids = Array.isArray(list?.ids) ? list.ids : []
      const rows = ids.slice(0, 8).map((id) => {
        const title = list?.byId?.[id]?.title || list?.byId?.[id]?.cwd || String(id)
        const count = projectionCountOf(list, id)
        return h('div', { key: String(id), className: 'dsh-ui-spike-muted', 'data-ui-spike': 'panel-session-row', 'data-session-id': String(id) }, String(title) + ' \u00b7 ui.spike count=' + String(count === null ? 'n/a' : count))
      })
      async function onEcho() {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const body = await hostEcho({ source: 'panel', sessions: ids.length })
          setEchoResult(JSON.stringify(body))
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        } finally {
          setBusy(false)
        }
      }
      return h(
        'div',
        { className: 'dsh-ui-spike-panel', 'data-ui-spike': 'panel' },
        h('h1', null, 'UI Spike'),
        h('div', { className: 'dsh-ui-spike-muted' }, 'Step 7 U0 external Host + /client seam probe. Stub state only; not part of the Step 0-4 core path.'),
        h('div', { className: 'dsh-ui-spike-card', 'data-ui-spike': 'panel-route-card' },
          h('strong', null, 'Host loopback route roundtrip'),
          h('div', { className: 'dsh-ui-spike-row' },
            h('button', { type: 'button', className: 'dsh-ui-spike-button', 'data-ui-spike': 'panel-echo-button', onClick: onEcho, disabled: busy }, busy ? 'Sending...' : 'POST /api/ui-spike/echo'),
          ),
          echoResult === '' ? null : h('pre', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'panel-echo-result', style: { whiteSpace: 'pre-wrap', marginTop: 8 } }, echoResult),
          error === '' ? null : h('div', { className: 'dsh-ui-spike-error', 'data-ui-spike': 'panel-error' }, error),
        ),
        h('div', { className: 'dsh-ui-spike-card', 'data-ui-spike': 'panel-projection-card' },
          h('strong', null, 'Session Projection wire: ui.spike'),
          h('div', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'panel-session-count' }, 'listed sessions: ' + String(ids.length)),
          rows.length === 0 ? h('div', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'panel-empty' }, 'No sessions yet.') : rows,
        ),
        h('div', { className: 'dsh-ui-spike-card', 'data-ui-spike': 'panel-slots-card' },
          h('strong', null, 'Registered spike seams'),
          h('div', { className: 'dsh-ui-spike-muted' }, 'sidebar.panellist + main panel \u00b7 sidebarRightTabs + sidebar.right.pane.tab \u00b7 sidebar.session.row.leading badge \u00b7 contextMenus workspace action \u00b7 commandUi /ui-spike-panel \u00b7 conversation.chat.turnTail'),
        ),
      )
    }

    function SpikeRowBadge(props) {
      const list = props.useSessions(state => state)
      const sessionId = props.sessionId
      const count = projectionCountOf(list, sessionId)
      const text = count !== null && count > 0 ? 'M' + String(count) : 'M'
      return h('span', {
        className: 'dsh-ui-spike-badge',
        title: 'UI spike badge (ui.spike count ' + String(count === null ? 'n/a' : count) + ')',
        'data-ui-spike': 'row-badge',
        'data-ui-count': String(count === null ? '' : count),
      }, text)
    }

    function SpikeTurnTail(props) {
      const state = props.useProjection(PROJECTION_KEY)
      const count = state !== undefined && typeof state.count === 'number' ? state.count : 0
      const [busy, setBusy] = React.useState(false)
      const [result, setResult] = React.useState('')
      const [error, setError] = React.useState('')
      async function onCommand() {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const outcome = await props.runHostCommand()
          if (outcome && outcome.ok === true) {
            const value = outcome.value
            setResult(typeof value === 'string' ? value : value && typeof value.text === 'string' ? value.text : JSON.stringify(value))
          } else {
            setError('command failed: ' + JSON.stringify(outcome?.error ?? outcome))
          }
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        } finally {
          setBusy(false)
        }
      }
      function onOpenTab() {
        try {
          props.openTab()
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        }
      }
      return h(
        'div',
        { className: 'dsh-ui-spike-tail', 'data-ui-spike': 'turn-tail', 'data-ui-count': String(count) },
        h('span', { className: 'dsh-ui-spike-pill' }, 'UI spike \u00b7 ui.spike count=' + String(count)),
        h('button', { type: 'button', className: 'dsh-ui-spike-button', 'data-ui-spike': 'turn-tail-command-button', onClick: onCommand, disabled: busy }, busy ? 'Running...' : 'Run /ui-spike'),
        h('button', { type: 'button', className: 'dsh-ui-spike-button', 'data-ui-spike': 'turn-tail-tab-button', onClick: onOpenTab }, 'Open UI Spike tab'),
        result === '' ? null : h('span', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'turn-tail-result' }, result),
        error === '' ? null : h('span', { className: 'dsh-ui-spike-error', 'data-ui-spike': 'turn-tail-error' }, error),
      )
    }

    function SpikeTabTitle() {
      return h('span', { 'data-ui-spike': 'right-tab-title' }, 'UI Spike')
    }

    function SpikeTab(props) {
      const state = props.useProjection(PROJECTION_KEY)
      const count = state !== undefined && typeof state.count === 'number' ? state.count : 0
      const lastAction = state !== undefined && state.lastAction !== null ? String(state.lastAction) : 'none'
      const [echoResult, setEchoResult] = React.useState('')
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      async function onEcho() {
        if (busy) return
        setBusy(true)
        setError('')
        try {
          const body = await hostEcho({ source: 'right-tab', sessionId: props.sessionId })
          setEchoResult(JSON.stringify(body))
        } catch (err) {
          setError(String(err && err.message ? err.message : err))
        } finally {
          setBusy(false)
        }
      }
      return h(
        'div',
        { className: 'dsh-ui-spike-panel', 'data-ui-spike': 'right-tab', 'data-ui-count': String(count) },
        h('h1', null, 'UI Spike Tab'),
        h('div', { className: 'dsh-ui-spike-muted' }, 'Session-scoped right-sidebar tab contributed by the external client bundle.'),
        h('div', { className: 'dsh-ui-spike-card', 'data-ui-spike': 'right-tab-projection-card' },
          h('strong', null, 'Wire projection ui.spike'),
          h('div', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'right-tab-count' }, 'count: ' + String(count) + ' \u00b7 lastAction: ' + lastAction),
        ),
        h('div', { className: 'dsh-ui-spike-card' },
          h('strong', null, 'Host route echo'),
          h('div', { className: 'dsh-ui-spike-row' },
            h('button', { type: 'button', className: 'dsh-ui-spike-button', 'data-ui-spike': 'right-tab-echo-button', onClick: onEcho, disabled: busy }, busy ? 'Sending...' : 'POST /api/ui-spike/echo'),
          ),
          echoResult === '' ? null : h('pre', { className: 'dsh-ui-spike-muted', 'data-ui-spike': 'right-tab-echo-result', style: { whiteSpace: 'pre-wrap', marginTop: 8 } }, echoResult),
          error === '' ? null : h('div', { className: 'dsh-ui-spike-error', 'data-ui-spike': 'right-tab-error' }, error),
        ),
      )
    }

    function apply(ctx) {
      const disposers = []
      disposers.push(mountStyle())

      disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 80,
        label: 'UI Spike',
      }, SpikeIcon)))

      disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
      }, SpikePanel)))

      disposers.push(ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
        name: 'sidebar.session.row.leading',
        id: 'ui-spike-badge',
        order: 80,
      }, SpikeRowBadge)))

      disposers.push(ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: 'ui-spike-turn-tail',
        order: 80,
        inject: (sessionId) => ({
          runHostCommand: () => ctx.remote.commands.execute(sessionId, '/ui-spike', []),
          openTab: () => { ctx.sidebarRight.openTab(TAB_KIND, { params: { sessionId } }) },
        }),
      }, SpikeTurnTail)))

      disposers.push(ctx.sidebarRightTabs.register({
        id: TAB_ID,
        kind: TAB_KIND,
        priority: 'extension',
        title: () => 'UI Spike',
      }))

      disposers.push(ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: TAB_ID,
      }, SpikeTab)))

      disposers.push(ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: TAB_ID,
      }, SpikeTabTitle)))

      disposers.push(ctx.contextMenus.register({
        id: 'ui-spike.workspace',
        target: 'workspace',
        order: 250,
        resolve: (target) => [{
          id: 'ui-spike-echo',
          label: 'UI Spike: send workspace echo to Host',
          run: async () => {
            try {
              const body = await hostEcho({ source: 'context-menu', workspaceId: target?.workspaceId ?? null, path: target?.path ?? null })
              ctx.contextMenus.notify('UI spike: workspace echo count ' + String(body.hostCount), true)
            } catch (err) {
              ctx.contextMenus.notify('UI spike: workspace echo failed', false)
            }
          },
        }],
      }))

      disposers.push(ctx.commandUi.register({
        name: 'ui-spike-panel',
        label: () => 'Open UI Spike panel',
        description: () => 'Switch the main view to the UI spike panel',
        available: () => true,
        ui: {
          kind: 'action',
          run: () => { ctx.layout.selectPanel(PANEL_ID) },
        },
      }))

      return function dispose() {
        for (let index = disposers.length - 1; index >= 0; index -= 1) {
          const disposer = disposers[index]
          if (typeof disposer === 'function') {
            try { disposer() } catch { /* withdrawal must not block other withdrawals */ }
          }
        }
        disposers.length = 0
      }
    }

    const module = { exports: {} }
    module.exports.name = NAME
    module.exports.inject = inject
    module.exports.apply = apply
    module.exports.PANEL_ID = PANEL_ID
    module.exports.TAB_KIND = TAB_KIND
    module.exports.PROJECTION_KEY = PROJECTION_KEY
    return module.exports
  },
})
