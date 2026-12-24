import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONTROL_TOOL_NAMES,
  isActivatedDeferredDefinition,
  isControlToolName,
  isDeferredToolDefinition,
  isNativeToolName,
  partitionToolView,
  preserveNativeDefinitions,
  viewInvalidationReason,
} from '../src/view-policy.js'
import { buildRunCodeDescription } from '../src/description.js'
import { buildPtcSystemGuidance } from '../src/guidance.js'

const cfg = {
  timeoutMs: 5000,
  memoryLimitBytes: 33554432,
  maxToolCalls: 100,
  maxReturnTypeChars: 80,
  autoBackgroundAfterMs: 300000,
}

const read = { name: 'read', description: 'Read a file.', parameters: { type: 'object', properties: { path: { type: 'string' } } } }
const bash = { name: 'bash', description: 'Run shell.', parameters: { type: 'object', properties: { command: { type: 'string' } } } }
const skill = { name: 'skill', description: 'Load a skill.', parameters: { type: 'object', properties: { name: { type: 'string' } } } }
const deferred = { name: 'bunny_task_list', description: 'List tasks.', deferLoading: true, parameters: { type: 'object', properties: {} } }
const search = { name: 'search_tools', description: 'Search.', parameters: { type: 'object', properties: {} } }

test('control/native classification maps official upstream roles', () => {
  for (const name of ['ask_user_question', 'skill', 'search_tools', 'bunny_ask_user', 'bunny_consent', 'bunny_send_to_user']) {
    assert.equal(isControlToolName(name), true, name + ' must be a top-level control tool')
  }
  assert.equal(CONTROL_TOOL_NAMES.has('ask_user_question'), true)
  assert.equal(isControlToolName('read'), false)
  assert.equal(isControlToolName('bash'), false)
  assert.equal(isNativeToolName('read'), true)
  assert.equal(isDeferredToolDefinition(deferred), true)
  assert.equal(isDeferredToolDefinition(read), false)
})

test('view invalidation covers turn start and same-turn tool activation', () => {
  assert.equal(viewInvalidationReason({ type: 'turn/start' }), 'turn-start')
  assert.equal(viewInvalidationReason({ type: 'plugin:mcode/tool-activation' }), 'tool-activation')
  assert.equal(viewInvalidationReason({ type: 'mcode/tool-activation' }), 'tool-activation')
  assert.equal(viewInvalidationReason({ type: 'tool/result' }), undefined)
})

test('preserveNativeDefinitions restores native tools dropped by a seam provider and keeps deferred hidden', () => {
  const raw = [search, skill, read, bash, deferred]
  const seam = [search]
  const merged = preserveNativeDefinitions(raw, seam)
  const names = merged.map((definition) => definition.name)
  assert.deepEqual(names, ['search_tools', 'skill', 'read', 'bash'])
  assert.equal(names.includes('bunny_task_list'), false)
})

test('partitionToolView exposes controls top-level and keeps ordinary native tools nested', () => {
  const ask = { name: 'ask_user_question', description: 'Ask.', parameters: { type: 'object', properties: {} } }
  const raw = [search, ask, skill, read, bash, deferred]
  const seam = [search, read, bash]
  const partition = partitionToolView(raw, seam)
  assert.deepEqual(partition.controlDefinitions.map((definition) => definition.name).sort(),
    ['ask_user_question', 'search_tools', 'skill'])
  assert.deepEqual(partition.childDefinitions.map((definition) => definition.name).sort(),
    ['bash', 'read'])
  assert.equal(partition.controlDefinitions.every((definition) => definition !== deferred), true)
  assert.deepEqual(partition.restoredNativeTools, ['ask_user_question', 'skill'])
})

test('run_code description lists top-level controls, nested tools, hints, and next-step activation', () => {
  const description = buildRunCodeDescription(cfg, [read, bash], {
    controlToolNames: ['search_tools', 'ask_user_question', 'skill'],
  })
  assert.match(description, /Only `run_code` and visible top-level control tools are top-level tools in this turn/)
  assert.match(description, /Top-level control tools visible alongside run_code in this turn: ask_user_question, search_tools, skill./)
  assert.match(description, /Tools callable inside `run_code` in this turn: bash, read./)
  assert.match(description, /Call top-level `ask_user_question/)
  assert.match(description, /Call top-level `skill/)
  assert.match(description, /Call top-level `search_tools/)
  assert.match(description, /`tools.read` to read files/)
  assert.match(description, /`tools.bash` only for builds/)
  assert.match(description, /next model step in this turn/)
  assert.match(description, /Available tool bindings/)
  assert.doesNotMatch(description, /next turn boundary|not callable in the current Turn/i)
  assert.match(description, /do not call internal sandbox bridges/)
})

test('PTC system guidance is generated from actual exposed child/control tools and forbids sandbox escapes', () => {
  const guidance = buildPtcSystemGuidance({
    childToolNames: ['read', 'bash'],
    controlToolNames: ['ask_user_question', 'skill', 'search_tools'],
  })
  assert.match(guidance, /Only `run_code` and visible top-level control tools are available as top-level tools/)
  assert.match(guidance, /Visible top-level control tools in this turn: ask_user_question, search_tools, skill/)
  assert.match(guidance, /Tools callable inside `run_code` in this turn: bash, read/)
  assert.match(guidance, /call it inside `run_code` as `await tools\.<name>\(args\)`/)
  assert.ok(guidance.includes('Do not attempt `node:fs`, `import`, `fetch`, or internal sandbox globals'))
  assert.ok(guidance.includes('default tool pipeline keeps its own timeout and background/monitor handling'))
  assert.ok(guidance.includes('sandbox.denied: true'))
})

test('PTC guidance and description never claim missing native tools are available', () => {
  const guidance = buildPtcSystemGuidance({ childToolNames: ['read'], controlToolNames: ['ask_user_question'] })
  assert.match(guidance, /Tools callable inside `run_code` in this turn: read\./)
  assert.doesNotMatch(guidance, /Shell work uses `tools\.bash`/)
  assert.doesNotMatch(guidance, /becomes callable inside `run_code` on the next model step/)
  assert.match(guidance, /do not assume any unlisted tool is available/)

  const emptyGuidance = buildPtcSystemGuidance({ childToolNames: [], controlToolNames: [] })
  assert.match(emptyGuidance, /No ordinary tools are callable inside `run_code` in this turn/)
  assert.doesNotMatch(emptyGuidance, /tools\.bash/)
  assert.doesNotMatch(emptyGuidance, /tools\.read/)

  const description = buildRunCodeDescription(cfg, [read], { controlToolNames: ['search_tools'] })
  assert.match(description, /Tools callable inside `run_code` in this turn: read\./)
  assert.doesNotMatch(description, /`tools\.bash`/)
  assert.doesNotMatch(description, /`tools\.grep`/)
  assert.match(description, /Tools not listed above are not exposed in this turn/)
})

test('runtime-only activated deferred definitions are marked and excluded from fixed declarations', () => {
  const marked = { ...deferred }
  Object.defineProperty(marked, Symbol.for('dsh.deferredActivated'), { value: true, enumerable: false })
  assert.equal(isActivatedDeferredDefinition(marked), true)
  assert.equal(isActivatedDeferredDefinition(deferred), false)
  const description = buildRunCodeDescription(cfg, [read], { controlToolNames: ['search_tools'] })
  assert.doesNotMatch(description, /bunny_task_list/)
})
