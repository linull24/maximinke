import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const testDir = dirname(fileURLToPath(import.meta.url))
const packageDir = resolve(testDir, '..')
const bundleRoot = resolve(packageDir, '..', '..')
const read = (path) => readFileSync(path, 'utf8')

test('UI package manifest declares Host entry + browser ./client half', () => {
  const pkg = JSON.parse(read(join(packageDir, 'package.json')))
  assert.equal(pkg.name, 'dsh-plugin-ui')
  assert.equal(pkg.main, 'host.js')
  assert.equal(pkg.exports['.'], './host.js')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.exports['./consent'], './src/consent.js')
  assert.equal(pkg.exports['./critic'], './src/critic.js')
  assert.equal(pkg.exports['./questions'], './src/questions.js')
  assert.equal(pkg.exports['./waits'], './src/waits.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(existsSync(join(packageDir, 'host.js')))
  assert.ok(existsSync(join(packageDir, 'client.js')))
  assert.ok(existsSync(join(packageDir, 'README.md')))
})

test('default bundle patch leaves UI optional and mounts required core packages', () => {
  const patch = read(join(bundleRoot, 'cordis.patch.yml'))
  const active = patch.split('\n').filter(line => !line.trimStart().startsWith('#')).join('\n')
  assert.ok(!active.includes('dsh-plugin-ui'), 'default patch leaves UI commented')
  for (const required of ['dsh-plugin-shell', 'dsh-plugin-compactor', 'dsh-plugin-prefix-freeze', 'dsh-plugin-ptc-quickjs']) assert.ok(active.includes(required))
})

test('client reuses official primitives and provides maximinke + needs-you panels', () => {
  const client = read(join(packageDir, 'client.js'))
  const host = read(join(packageDir, 'host.js'))
  for (const needle of [
    "require('@deepseek-ai/dsh-client-ui-primitives/client')",
    'h(Button', 'h(Tag', 'h(Tooltip', 'h(Checkbox', 'h(Input', 'h(InlineEditor',
    'IconAgentPresetOutlineMedium', 'IconChecklistOutlineMedium', 'IconWorkspaceTreeOutlineMedium', 'IconSparkleMedium',
    "label: 'maximinke'", 'key: DECISIONS_PANEL_ID', '待回答', '待确认', '展开回答', '提交回答', '其他回答', '工作区与内置 Bunny', '事项简报', '任务详情', '交付物', '等待台',
    'sidebar.panellist', 'main', 'sidebarRightTabs', 'conversation.chat.turnTail', 'conversation.session.header.utilities', '/api/dsh-ui/decisions',
    "'remote:commands'", 'remote.commands.execute',
    'sessionPanelActivities', 'ui-tasks', 'ui-async', 'conversation.session.panel.activity.icon', 'conversation.session.panel.activity.item.actions',
    "dsh-resource://subagentchat/session/", 'subagentchat', '方案', '目标契合程度',
  ]) {
    assert.ok(client.includes(needle), 'client missing: ' + needle)
  }
  const cdot = String.fromCharCode(0x00b7)
  assert.ok(!client.includes(cdot), 'client must not use midpoint separators')
  assert.ok(!client.includes("h('svg'"), 'client must not hand-draw SVG icons')
  assert.ok(!client.includes("kind: 'subagent-chat'"), 'subagent chat must use the official resource address string')
  assert.ok(!client.includes("'remote.commands'"), 'dsh 0.4 remote namespace service is remote:commands, not remote.commands')
  assert.ok(!client.includes('searchMode'), 'popupSelect has no searchMode field in dsh 0.4')
  assert.ok(client.includes("'dsh-resource://subagentchat/session/' + encodeURIComponent(child) + '?parent=' + encodeURIComponent(parent) + '&mode=' + encodeURIComponent(mode)"), 'subagent chat address matches official sidebar-right contract')
  assert.ok(client.includes("key: 'ui-tasks',\n          inject: function () { return taskRowActions }"), 'task rows register the official keyed actions slot')
  for (const needle of ['CONSENT_LIST_PATH', 'CONSENT_STREAM_PATH', 'CONSENT_ANSWER_PATH', 'CONSENT_TOOL_NAME', 'deliverConsentMessage', 'registerConsent', 'applyConsentAnswers', 'seedVisible', 'user-questions/request', 'tools/pre-execute', 'questionCriticMode', 'questionPanel', 'registerPanelQuestion', 'removeQuestionByCallId', 'deliverQuestionAnswer', 'isPanelQuestionRequest', 'claimPanelQuestion', 'applyQuestionAnswers', 'abandonPendingQuestions', 'listQuestions']) {
    assert.ok(host.includes(needle), 'host missing: ' + needle)
  }
})

test('UI product code carries no polling timers', () => {
  const files = ['host.js', 'client.js', 'src/projection.js', 'src/library.js', 'src/config.js', 'src/projects.js', 'src/consent.js', 'src/critic.js', 'src/questions.js', 'src/waits.js']
  for (const file of files) {
    const text = read(join(packageDir, file))
    assert.ok(!text.includes('setInterval'), file + ' must not contain setInterval')
    assert.ok(!text.includes('setTimeout'), file + ' must not contain setTimeout')
  }
})

test('project state machine provides built-in provisioning, visible seed call, pin restore and uninstall cleanup', () => {
  const projects = read(join(packageDir, 'src/projects.js'))
  for (const needle of ['provisionRecord', 'seedVisible', 'defaultProjectRecord', 'cleanupOnUninstall', 'pinSession', 'unpinSession', 'retiredReason: \'workspace-deleted\'']) {
    assert.ok(projects.includes(needle), 'projects.js missing: ' + needle)
  }
})
