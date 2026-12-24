#!/usr/bin/env node
/**
 * Isolated real-dsh headless verification for maximinke Step 5D
 * (PTC auto-background: run_code > autoBackgroundAfterMs moves to background
 * monitor without blocking the current Turn).
 *
 * Creates a temporary DSH_HOME with a headless profile, links the bundle
 * packages and fixtures, runs the real dsh CLI with the deterministic fixture
 * model, asserts observable results, and removes the temporary home afterwards.
 * The user's $HOME/.dsh profile and settings are never read or changed.
 *
 * Covers: 5A monitor carrier (single wake + projection + store commit + fork /
 * cold replay), optional 5A absence -> native ctx.jobs fallback and explicit
 * degradation, cancel in both modes, autoBackgroundAfterMs=0 disable, in-process
 * unload cleanup, and static no-polling checks.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createAsyncProjectionDefinition } from '../packages/async/src/projection.js'

const bundleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(bundleRoot, '..')

function resolveDshBin() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN
  const conventional = join(process.env.HOME ?? '', '.dsh', 'bin', 'dsh')
  if (existsSync(conventional)) return conventional
  const probe = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return 'dsh'
  throw new Error('dsh executable not found; set DSH_BIN=/path/to/dsh')
}

const DSH_BIN = resolveDshBin()

function linkPackage(profileDir, packageName, sourceDir) {
  if (!existsSync(sourceDir)) return
  const target = join(profileDir, 'node_modules', ...packageName.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  if (!existsSync(target)) symlinkSync(sourceDir, target, 'dir')
}

function setupProfile(homeDir) {
  const profileDir = join(homeDir, 'profiles', 'headless')
  mkdirSync(join(profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-headless',
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
        patchReload: 'startup',
      },
    },
  }, null, 2) + '\n')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n')
  linkPackage(profileDir, 'dsh-plugin-shell', join(bundleRoot, 'packages', 'shell'))
  linkPackage(profileDir, 'dsh-plugin-compactor', join(bundleRoot, 'packages', 'compactor'))
  linkPackage(profileDir, 'dsh-plugin-prefix-freeze', join(bundleRoot, 'packages', 'prefix-freeze'))
  linkPackage(profileDir, 'dsh-plugin-ptc-quickjs', join(bundleRoot, 'packages', 'ptc-quickjs'))
  linkPackage(profileDir, 'dsh-plugin-tool-search', join(bundleRoot, 'packages', 'tool-search'))
  linkPackage(profileDir, 'dsh-plugin-async', join(bundleRoot, 'packages', 'async'))
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@dsh-fixture/verify-ptc-bg', join(bundleRoot, 'tests', 'fixtures', 'verify-ptc-bg'))
  return profileDir
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  throw new TypeError('unsupported test patch scalar: ' + typeof value)
}

function patchYaml({ model = 'fixture-model', rows = [], disableBasicCompaction = false } = {}) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-fixture',
    '    model: ' + yamlScalar(model),
  ]
  if (disableBasicCompaction) {
    lines.push('- id: compaction-basic', '  config:', '    auto: false')
  }
  lines.push('- insert:')
  for (const row of rows) {
    lines.push('    - id: ' + row.id)
    lines.push('      name: ' + yamlScalar(row.name))
    if (row.config !== undefined) {
      lines.push('      config:')
      for (const [key, value] of Object.entries(row.config)) {
        lines.push('        ' + key + ': ' + yamlScalar(value))
      }
    }
  }
  return lines.join('\n') + '\n'
}

function llmRow(logFile, scenario, extra = {}) {
  return {
    id: 'verify-llm',
    name: '@dsh-fixture/verify-llm',
    config: {
      logFile,
      scenario,
      contextWindow: 128000,
      defaultMaxTokens: 4096,
      ...extra,
    },
  }
}

function freezeRow(probeFile) {
  return {
    id: 'prefix-freeze',
    name: 'dsh-plugin-prefix-freeze',
    config: { enabled: true, probeFile },
  }
}

function ptcRow(probeFile, extra = {}) {
  return {
    id: 'ptc-quickjs',
    name: 'dsh-plugin-ptc-quickjs',
    config: {
      enabled: true,
      probeFile,
      timeoutMs: 5000,
      memoryLimitBytes: 16 * 1024 * 1024,
      ...extra,
    },
  }
}

function asyncRow(probeFile, extra = {}) {
  return {
    id: 'async',
    name: 'dsh-plugin-async',
    config: {
      enabled: true,
      probeFile,
      wakeMaxConsecutiveWakes: 5,
      wakeDedupeWindowMs: 30000,
      ...extra,
    },
  }
}

function fixtureBgRow(probeFile, extra = {}) {
  return {
    id: 'verify-ptc-bg',
    name: '@dsh-fixture/verify-ptc-bg',
    config: {
      probeFile,
      ...extra,
    },
  }
}

function runHeadless(homeDir, overlayName, patchText, args, options = {}) {
  const overlayPath = join(homeDir, overlayName)
  writeFileSync(overlayPath, patchText)
  const started = Date.now()
  const result = spawnSync(DSH_BIN, ['--profile', 'headless', '--patch', overlayPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 180_000,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (result.error) throw result.error
  return { ...result, elapsedMs: Date.now() - started }
}

function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
}

function mainCalls(logFile) {
  return parseJsonLines(logFile).filter((entry) => entry.purpose === null)
}

function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

function toolMessageText(messages) {
  return (messages ?? [])
    .filter((message) => message?.role === 'tool')
    .map((message) => messageText(message))
    .join('\n')
}

function allMessagesWithSource(calls, sourceKind) {
  const out = []
  for (const call of calls ?? []) {
    for (const message of call?.messages ?? []) {
      if (message?.role === 'user' && message?.source?.kind === sourceKind) {
        out.push({
          callTime: call.time,
          sessionId: call.sessionId,
          text: messageText(message),
          source: message.source,
        })
      }
    }
  }
  return out
}

function stripInherited(state) {
  if (state === undefined || state === null) return null
  const { inheritedEventCount: _ignored, ...rest } = state
  return rest
}

function foldPluginRecords(probeRows) {
  const def = createAsyncProjectionDefinition()
  let state = def.init({ id: 'fixture' }, 0)
  const records = probeRows
    .filter((row) => row.kind === 'plugin-record')
    .sort((a, b) => a.seq - b.seq)
  for (const record of records) {
    state = def.apply(state, {
      type: record.type,
      seq: record.seq,
      data: record.data,
    })
  }
  return state
}

const results = []

function recordPass(name, detail) {
  results.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

function assertRunOk(run, expectedText) {
  assert.equal(run.status, 0, run.stderr + '\n' + run.stdout)
  if (expectedText !== undefined && expectedText !== '') {
    assert.match(run.stdout, new RegExp(expectedText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  }
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs', 'design.md')), 'script must run inside maximinke repository')
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const homeDir = mkdtempSync(join(tmpdir(), 'maximinke-step5d-'))
  setupProfile(homeDir)
  console.log('isolated DSH_HOME: ' + homeDir)

  try {
    // ---- Static default patch + no-polling assertions ----
    {
      const patch = readFileSync(join(bundleRoot, 'cordis.patch.yml'), 'utf8')
      const activeLines = patch.split('\n').filter((line) => {
        const trimmed = line.trim()
        return trimmed !== '' && !trimmed.startsWith('#')
      })
      assert.equal(activeLines.some((line) => line.includes('dsh-plugin-ptc-quickjs')), true,
        'default patch keeps Step 3 ptc-quickjs mounted')
      assert.equal(activeLines.some((line) => line.includes('dsh-plugin-async')), false,
        'default patch keeps optional Step 5A async disabled')
      assert.equal(activeLines.some((line) => line.includes('autoBackgroundAfterMs: 300000')), true,
        'default patch shows autoBackgroundAfterMs: 300000 on the core ptc row')
      const bgSource = readFileSync(join(bundleRoot, 'packages', 'ptc-quickjs', 'src', 'background.js'), 'utf8')
      const ptcIndex = readFileSync(join(bundleRoot, 'packages', 'ptc-quickjs', 'index.js'), 'utf8')
      const asyncMonitors = readFileSync(join(bundleRoot, 'packages', 'async', 'src', 'monitors.js'), 'utf8')
      for (const [name, source] of [['background.js', bgSource], ['index.js', ptcIndex], ['monitors.js', asyncMonitors]]) {
        assert.equal(/setInterval\s*\(/.test(source), false, name + ' must not use setInterval')
      }
      assert.equal(/while\s*\(/.test(bgSource), false, 'background.js contains no polling loop')
      recordPass('Step 5D default patch + no-polling static', 'default patch keeps ptc core active (autoBackgroundAfterMs 300000) and 5A optional; no setInterval or polling loops in new code')
    }

    // ---- 5A monitor path: auto-background complete, single wake, projection, store, fork + replay ----
    let completeSessionId
    let completeExpectedState
    let completeMonitorId
    {
      const logFile = join(homeDir, 'step5d-complete-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-complete-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-complete-ptc.jsonl')
      const asyncProbe = join(homeDir, 'step5d-complete-async.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-complete', { backgroundReplyDelayMs: 2200 }),
          freezeRow(join(homeDir, 'step5d-complete-freeze.jsonl')),
          asyncRow(asyncProbe),
          ptcRow(ptcProbe, { autoBackgroundAfterMs: 150 }),
          fixtureBgRow(fixtureProbe, { forkCheckTurn: 1 }),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-complete.yml', patch, ['ptc background complete task'])
      assertRunOk(run, 'ptc-bg-wake-finished')
      const calls = mainCalls(logFile)
      assert.ok(calls.length >= 3, 'turn 1 run_code + continuation + wake turn; got ' + String(calls.length) + ' calls')
      const first = calls[0]
      assert.equal(first.tools.length, 1)
      assert.equal(first.tools[0].name, 'run_code')
      assert.match(first.tools[0].description, /if this program has not returned after 150 ms/,
        'run_code description tells the model about the configured auto-background window')
      assert.equal(first.reply?.kind, 'tool')
      assert.equal(first.reply?.name, 'run_code')
      completeSessionId = first.sessionId
      assert.ok(completeSessionId)

      const second = calls[1]
      assert.equal(second.reply?.kind, 'text')
      assert.equal(second.reply?.text, 'ptc-bg-continued')
      const handleText = toolMessageText(second.messages)
      assert.match(handleText, /moved to background monitor monitor-/)
      assert.match(handleText, /wait kind "monitor" target/)
      assert.match(handleText, /monitor_cancel monitor_id/)
      assert.match(handleText, /job_kill job_id/)

      const wakeMessages = allMessagesWithSource(calls, 'wake')
      assert.equal(wakeMessages.length, 1, 'one wake completion message in model-visible history')
      assert.equal(wakeMessages[0].source.wakeReason, 'monitor')
      assert.match(wakeMessages[0].text, /bg-token/)
      assert.match(wakeMessages[0].text, /run_code background result/)
      assert.equal(allMessagesWithSource(calls, 'tool-jobs').length, 0,
        '5A path suppresses native tool-jobs completion notice (no duplicate notification)')

      const fixtureRows = parseJsonLines(fixtureProbe)
      const slowStart = fixtureRows.find((row) => row.kind === 'slow-start')
      const slowDone = fixtureRows.find((row) => row.kind === 'slow-done')
      assert.ok(slowStart && slowDone)
      assert.equal(fixtureRows.some((row) => row.kind === 'slow-aborted'), false)
      const completeJobEvents = fixtureRows.filter((row) => row.kind === 'job-event')
      const completeRegistered = completeJobEvents.find((row) => row.type === 'job/registered')
      const completeSettled = completeJobEvents.find((row) => row.type === 'job/settled')
      assert.ok(completeRegistered && completeSettled, 'background monitor uses native ctx.jobs job records (Web Jobs UI visible)')
      assert.equal(completeRegistered.data.kind, 'monitor')
      assert.equal(completeSettled.data.kind, 'monitor')
      assert.equal(completeSettled.data.status, 'completed')
      const continuedRequest = parseJsonLines(logFile).find((entry) => entry.purpose === null && entry.reply?.text === 'ptc-bg-continued')
      assert.ok(continuedRequest)
      assert.ok(continuedRequest.time < slowDone.time,
        'current Turn continued before the slow background program finished (non-blocking)')

      const wakeRows = fixtureRows.filter((row) => row.kind === 'wake-message')
      assert.equal(wakeRows.length, 1, 'exactly one delivered wake SessionEvent')
      assert.equal(wakeRows[0].sourceKind, 'wake')
      assert.equal(wakeRows[0].wakeReason, 'monitor')
      assert.match(wakeRows[0].text, /bg-token/)

      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      assert.ok(pluginRecords.every((row) => row.ignorable === true))
      const monitorEvents = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event')
      const closedEvents = monitorEvents.filter((row) => row.data.eventKind === 'closed')
      assert.equal(closedEvents.length, 1)
      assert.equal(closedEvents[0].data.sourceType, 'ptc')
      assert.match(closedEvents[0].data.text, /bg-token/)
      assert.equal(monitorEvents.some((row) => row.data.eventKind === 'cancelled' || row.data.eventKind === 'deadline'), false)
      completeMonitorId = closedEvents[0].data.monitorId
      assert.match(completeMonitorId, /^monitor-/)
      const monitorIndex = pluginRecords.findIndex((row) => row.type === 'plugin:async/monitor-event')
      const wakeIndex = pluginRecords.findIndex((row) => row.type === 'plugin:async/wake')
      assert.ok(wakeIndex > monitorIndex, 'monitor SessionEvent is logged before the wake record/delivery')
      const wakeRecords = pluginRecords.filter((row) => row.type === 'plugin:async/wake')
      assert.equal(wakeRecords.length, 1)
      assert.equal(wakeRecords[0].data.reason, 'monitor')
      assert.equal(wakeRecords[0].data.outcome, 'inject', 'busy Turn receives the background result via inject without opening a new Turn')
      const storeRecords = pluginRecords.filter((row) => row.type === 'plugin:ptc-quickjs/ptc-store')
      assert.equal(storeRecords.length, 1)
      assert.match(JSON.stringify(storeRecords[0].data.entries ?? {}), /bg-token/)

      completeExpectedState = foldPluginRecords(fixtureRows)
      assert.equal(completeExpectedState.monitors[completeMonitorId].closedCount, 1)
      assert.equal(completeExpectedState.wakeCount, 1)
      const stops = fixtureRows.filter((row) => row.kind === 'turn-stopping')
      const lastStop = stops[stops.length - 1]
      assert.ok(lastStop)
      const liveAtStop = stripInherited(lastStop.projection)
      const expectedBeforeTurnStopping = stripInherited(completeExpectedState)
      if (liveAtStop !== null && expectedBeforeTurnStopping !== null) {
        // The 5A agent/turn-stopping listener writes turn-meta after the fixture
        // logger observes the projection at the same event; compare everything
        // else here (cold replay below compares the persisted projection fully).
        delete liveAtStop.silentTurns
        delete expectedBeforeTurnStopping.silentTurns
      }
      assert.equal(JSON.stringify(liveAtStop), JSON.stringify(expectedBeforeTurnStopping),
        'live async projection matches the pure record fold (before the turn-meta append)')

      const forkRow = fixtureRows.find((row) => row.kind === 'ptc-bg-fork' && row.turn === 1)
      assert.ok(forkRow, 'fork check ran at turn 1 after wake history')
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      assert.equal(forkRow.projectionEqual, true)
      assert.equal(forkRow.storeEqual, true)
      assert.ok(forkRow.inheritedEventCount > 0)
      assert.equal(forkRow.parentMonitorEvents, forkRow.childMonitorEvents)
      assert.match(forkRow.parentStore, /bg-token/)

      const asyncRows = parseJsonLines(asyncProbe)
      assert.equal(asyncRows.filter((row) => row.event === 'apply').length, 1)
      assert.equal(asyncRows.filter((row) => row.event === 'dispose').length, 1)
      const monitorStart = asyncRows.find((row) => row.event === 'monitor-start')
      assert.ok(monitorStart)
      assert.equal(monitorStart.sourceType, 'ptc')
      assert.equal(monitorStart.taskBacked, true)
      assert.equal(monitorStart.ttlMs, 1800000, 'background monitor uses the 30-minute default TTL')
      const finalized = asyncRows.find((row) => row.event === 'monitor-finalized')
      assert.ok(finalized)
      assert.equal(finalized.status, 'closed')
      assert.equal(asyncRows.filter((row) => row.event === 'wake-deliver').length, 1)
      const asyncDispose = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(asyncDispose.after.monitors.monitors, 0)
      assert.equal(asyncDispose.after.monitors.timers, 0)
      assert.equal(asyncDispose.after.monitors.waiters, 0)

      const ptcRows = parseJsonLines(ptcProbe)
      const ptcApply = ptcRows.find((row) => row.event === 'apply')
      assert.equal(ptcApply.autoBackgroundAfterMs, 150)
      assert.equal(ptcApply.wallTimeoutEnforced, false)
      const seamAttached = ptcRows.find((row) => row.event === 'background-monitor-seam-attached')
      assert.ok(seamAttached)
      assert.equal(seamAttached.hasStartTask, true)
      const backgrounded = ptcRows.find((row) => row.event === 'run-backgrounded')
      assert.ok(backgrounded)
      assert.equal(backgrounded.mode, 'monitor')
      assert.equal(backgrounded.monitorId, completeMonitorId)
      assert.equal(backgrounded.timeoutMs, 150)
      const bgResult = ptcRows.find((row) => row.event === 'run-background-result')
      assert.ok(bgResult)
      assert.equal(bgResult.mode, 'monitor')
      assert.equal(bgResult.ok, true)
      assert.equal(bgResult.errorCode, null)
      assert.equal(ptcRows.some((row) => row.event === 'run-result'), false,
        'backgrounded run_code uses the background result probe, not the inline run-result probe')
      const storePersisted = ptcRows.find((row) => row.event === 'store-persisted-background')
      assert.ok(storePersisted)
      assert.ok(storePersisted.keys.includes('bg_key'))
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.ok(ptcDispose)
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.background.backgrounds, 0)
      assert.equal(ptcDispose.background.timers, 0)
      assert.equal(ptcDispose.poolAfter.disposed, true)
      assert.equal(ptcDispose.poolAfter.active, 0)
      recordPass('Step 5D 5A monitor background complete', 'run_code >150ms returned handle immediately and Turn continued before slow tool finished; single monitor closed event/wake/projection delivered result; background store persisted; fork equal; dispose zero residue')

      // ---- Cold replay of the background-completed session ----
      const replayLog = join(homeDir, 'step5d-replay-llm.jsonl')
      const replayFixture = join(homeDir, 'step5d-replay-fixture.jsonl')
      const replayPatch = patchYaml({
        rows: [
          llmRow(replayLog, 'ptc-bg-replay'),
          freezeRow(join(homeDir, 'step5d-replay-freeze.jsonl')),
          asyncRow(join(homeDir, 'step5d-replay-async.jsonl')),
          ptcRow(join(homeDir, 'step5d-replay-ptc.jsonl'), { autoBackgroundAfterMs: 150 }),
          fixtureBgRow(replayFixture, { logProjectionReplay: true }),
        ],
      })
      const replayRun = runHeadless(homeDir, 'step5d-replay.yml', replayPatch, ['--session-id', completeSessionId, 'replay background session'])
      assertRunOk(replayRun, 'ptc-bg-replay-finished')
      const replayCalls = mainCalls(replayLog)
      assert.ok(replayCalls.length >= 1)
      const replayWake = allMessagesWithSource(replayCalls, 'wake')
      assert.ok(replayWake.some((entry) => entry.text.includes('bg-token')),
        'replayed session keeps the background wake result in model-visible history')
      const replayToolText = toolMessageText(replayCalls[0].messages)
      assert.match(replayToolText, /moved to background monitor monitor-/,
        'replayed session keeps the background handle tool result')
      const replayRows = parseJsonLines(replayFixture)
      const replayStateRow = replayRows.find((row) => row.kind === 'projection-replay')
      assert.ok(replayStateRow)
      assert.equal(JSON.stringify(stripInherited(replayStateRow.state)), JSON.stringify(stripInherited(completeExpectedState)),
        'cold replay folds plugin records to the same async projection state')
      recordPass('Step 5D 5A cold replay', 'replayed session preserves model-visible background handle + wake result and reconstructs identical async projection')
    }

    // ---- 5A cancel path: one cancelled notice, cooperative abort, no residue ----
    {
      const logFile = join(homeDir, 'step5d-cancel-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-cancel-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-cancel-ptc.jsonl')
      const asyncProbe = join(homeDir, 'step5d-cancel-async.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-cancel-5a'),
          freezeRow(join(homeDir, 'step5d-cancel-freeze.jsonl')),
          asyncRow(asyncProbe),
          ptcRow(ptcProbe, { autoBackgroundAfterMs: 150 }),
          fixtureBgRow(fixtureProbe, {}),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-cancel.yml', patch, ['ptc background cancel task'])
      assertRunOk(run, '')
      assert.match(run.stdout, /ptc-bg-cancel-(?:wake-)?finished/)
      const calls = mainCalls(logFile)
      assert.ok(calls.filter((call) => call.reply?.kind === 'tool' && call.reply?.name === 'run_code').length >= 2,
        'model ran a second run_code for the nested cancel call')
      const fixtureRows = parseJsonLines(fixtureProbe)
      const toolResults = fixtureRows.filter((row) => row.kind === 'tool-result' && row.toolName === 'monitor_cancel')
      assert.ok(toolResults.length >= 1)
      assert.equal(toolResults[0].isError, false)
      assert.match(toolResults[0].text, /cancelled/)
      const slowAborted = fixtureRows.find((row) => row.kind === 'slow-aborted')
      assert.ok(slowAborted, 'cancelling the background monitor aborts the nested slow tool')
      assert.equal(fixtureRows.some((row) => row.kind === 'slow-done'), false)
      const wakeRows = fixtureRows.filter((row) => row.kind === 'wake-message')
      assert.equal(wakeRows.length, 1, 'cancel sends one cancelled notice')
      assert.equal(wakeRows[0].sourceKind, 'wake')
      assert.match(wakeRows[0].text, /cancelled/)
      const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
      const monitorEvents = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event')
      assert.equal(monitorEvents.length, 1)
      assert.equal(monitorEvents[0].data.eventKind, 'cancelled')
      const cancelWake = pluginRecords.filter((row) => row.type === 'plugin:async/wake')
      assert.equal(cancelWake.length, 1)
      assert.equal(cancelWake[0].data.reason, 'monitor')
      const expected = foldPluginRecords(fixtureRows)
      assert.equal(expected.monitors[monitorEvents[0].data.monitorId].cancelledCount, 1)
      assert.equal(expected.monitors[monitorEvents[0].data.monitorId].closedCount, 0)

      const ptcRows = parseJsonLines(ptcProbe)
      assert.ok(ptcRows.some((row) => row.event === 'nested-dispatch' && row.toolName === 'monitor_cancel'),
        'cancel traversed the nested PTC pipeline')
      assert.equal(ptcRows.find((row) => row.event === 'run-backgrounded')?.mode, 'monitor')
      const bgResult = ptcRows.find((row) => row.event === 'run-background-result')
      assert.ok(bgResult)
      assert.equal(bgResult.mode, 'monitor')
      assert.equal(bgResult.errorCode, 'aborted')
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.background.backgrounds, 0)
      const asyncRows = parseJsonLines(asyncProbe)
      const finalized = asyncRows.find((row) => row.event === 'monitor-finalized')
      assert.ok(finalized)
      assert.equal(finalized.status, 'cancelled')
      const asyncDispose = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(asyncDispose.after.monitors.monitors, 0)
      assert.equal(asyncDispose.after.monitors.timers, 0)
      recordPass('Step 5D 5A cancel', 'monitor_cancel emitted one cancelled event/wake, aborted nested slow tool, left zero monitor/task residue')
    }

    // ---- 5A absent: native ctx.jobs fallback complete + explicit degradation ----
    {
      const logFile = join(homeDir, 'step5d-fallback-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-fallback-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-fallback-ptc.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-complete', { backgroundReplyDelayMs: 2200 }),
          freezeRow(join(homeDir, 'step5d-fallback-freeze.jsonl')),
          ptcRow(ptcProbe, { autoBackgroundAfterMs: 150 }),
          fixtureBgRow(fixtureProbe, { forkCheckTurn: 1 }),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-fallback.yml', patch, ['ptc background no 5a fallback'])
      assertRunOk(run, 'ptc-bg-wake-finished')
      const calls = mainCalls(logFile)
      assert.ok(calls.length >= 3)
      const handleText = toolMessageText(calls[1].messages)
      assert.match(handleText, /moved to background monitor ptc-background-/)
      assert.match(handleText, /Step 5A async layer is not mounted: degraded to native dsh jobs fallback/)
      assert.match(handleText, /job_output job_id "ptc-background-/)
      assert.match(handleText, /job_kill job_id "ptc-background-/)
      const toolJobsMessages = allMessagesWithSource(calls, 'tool-jobs')
      assert.equal(toolJobsMessages.length, 1, 'native tool-jobs delivers one completion notification')
      assert.match(toolJobsMessages[0].text, /bg-token/)
      assert.equal(allMessagesWithSource(calls, 'wake').length, 0)

      const fixtureRows = parseJsonLines(fixtureProbe)
      const wakeRows = fixtureRows.filter((row) => row.kind === 'wake-message')
      assert.equal(wakeRows.length, 1)
      assert.equal(wakeRows[0].sourceKind, 'tool-jobs')
      assert.match(wakeRows[0].text, /bg-token/)
      assert.equal(fixtureRows.some((row) => row.kind === 'plugin-record' && row.type === 'plugin:async/monitor-event'), false,
        'no async monitor event when Step 5A is absent')
      const jobEvents = fixtureRows.filter((row) => row.kind === 'job-event')
      const registered = jobEvents.find((row) => row.type === 'job/registered')
      const settled = jobEvents.find((row) => row.type === 'job/settled')
      assert.ok(registered && settled)
      assert.equal(registered.data.kind, 'ptc-background')
      assert.equal(settled.data.kind, 'ptc-background')
      assert.equal(settled.data.status, 'completed')
      const slowDone = fixtureRows.find((row) => row.kind === 'slow-done')
      assert.ok(slowDone)
      assert.ok(calls[1].time < slowDone.time, 'fallback also frees the current Turn before the slow tool finishes')

      const forkRow = fixtureRows.find((row) => row.kind === 'ptc-bg-fork' && row.turn === 1)
      assert.ok(forkRow)
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      assert.equal(forkRow.projectionEqual, true)
      assert.equal(forkRow.storeEqual, true)
      assert.match(forkRow.parentStore, /bg-token/)

      const ptcRows = parseJsonLines(ptcProbe)
      assert.equal(ptcRows.some((row) => row.event === 'background-monitor-seam-attached'), false)
      const started = ptcRows.find((row) => row.event === 'auto-background-started')
      assert.ok(started)
      assert.equal(started.adapter, 'jobs')
      assert.equal(started.degraded, 'step-5a-absent')
      const bgResult = ptcRows.find((row) => row.event === 'run-background-result')
      assert.ok(bgResult)
      assert.equal(bgResult.mode, 'jobs')
      assert.equal(bgResult.ok, true)
      const storePersisted = ptcRows.find((row) => row.event === 'store-persisted-background')
      assert.ok(storePersisted && storePersisted.keys.includes('bg_key'))
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.background.backgrounds, 0)
      recordPass('Step 5D no-5A native jobs fallback', 'core PTC runs without 5A; timeout degrades explicitly to ptc-background native job with one tool-jobs notification, store/fork equal, zero residue')
    }

    // ---- no 5A fallback cancel via job_kill ----
    {
      const logFile = join(homeDir, 'step5d-fallback-cancel-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-fallback-cancel-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-fallback-cancel-ptc.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-cancel-jobs'),
          freezeRow(join(homeDir, 'step5d-fallback-cancel-freeze.jsonl')),
          ptcRow(ptcProbe, { autoBackgroundAfterMs: 150 }),
          fixtureBgRow(fixtureProbe, {}),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-fallback-cancel.yml', patch, ['ptc fallback cancel task'])
      assertRunOk(run, '')
      assert.match(run.stdout, /ptc-bg-cancel-(?:wake-)?finished/)
      const calls = mainCalls(logFile)
      assert.ok(calls.filter((call) => call.reply?.kind === 'tool' && call.reply?.name === 'run_code').length >= 2,
        'model ran a second run_code for the nested cancel call')
      const fixtureRows = parseJsonLines(fixtureProbe)
      const slowAborted = fixtureRows.find((row) => row.kind === 'slow-aborted')
      assert.ok(slowAborted, 'job_kill cancels the background run and aborts the nested slow tool')
      assert.equal(fixtureRows.some((row) => row.kind === 'slow-done'), false)
      const jobEvents = fixtureRows.filter((row) => row.kind === 'job-event')
      assert.ok(jobEvents.some((row) => row.type === 'job/registered' && row.data.kind === 'ptc-background'))
      const settled = jobEvents.find((row) => row.type === 'job/settled')
      assert.ok(settled)
      assert.equal(settled.data.status, 'killed')
      assert.ok(fixtureRows.some((row) => row.kind === 'tool-result' && row.toolName === 'job_kill' && row.isError === false),
        'nested job_kill cancelled the fallback job successfully')
      const ptcRows = parseJsonLines(ptcProbe)
      assert.ok(ptcRows.some((row) => row.event === 'nested-dispatch' && row.toolName === 'job_kill'))
      const bgResult = ptcRows.find((row) => row.event === 'run-background-result')
      assert.ok(bgResult)
      assert.equal(bgResult.mode, 'jobs')
      assert.equal(bgResult.errorCode, 'aborted')
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.background.backgrounds, 0)
      recordPass('Step 5D no-5A cancel via job_kill', 'native job_kill cancelled ptc-background, aborted nested tool, settled killed with no running residue')
    }

    // ---- autoBackgroundAfterMs=0 disables auto-background; original blocking path ----
    {
      const logFile = join(homeDir, 'step5d-disable-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-disable-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-disable-ptc.jsonl')
      const asyncProbe = join(homeDir, 'step5d-disable-async.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-disable'),
          freezeRow(join(homeDir, 'step5d-disable-freeze.jsonl')),
          asyncRow(asyncProbe),
          ptcRow(ptcProbe, { autoBackgroundAfterMs: 0, timeoutMs: 3000 }),
          fixtureBgRow(fixtureProbe, {}),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-disable.yml', patch, ['ptc background disabled task'])
      assertRunOk(run, 'ptc-bg-inline-finished')
      const calls = mainCalls(logFile)
      assert.equal(calls.length, 2, 'only run_code + final text; no wake turn')
      const toolText = toolMessageText(calls[1].messages)
      assert.match(toolText, /disable-token/)
      assert.equal(toolText.includes('moved to background monitor'), false,
        'disabled auto-background keeps the inline blocking result')
      assert.equal(allMessagesWithSource(calls, 'wake').length, 0)
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.find((row) => row.kind === 'slow-done'))
      assert.equal(fixtureRows.some((row) => row.kind === 'slow-aborted'), false)
      assert.equal(fixtureRows.filter((row) => row.kind === 'wake-message').length, 0)
      assert.ok(calls[1].time > fixtureRows.find((row) => row.kind === 'slow-done').time,
        'disabled mode waits for the inline slow tool before the next model step')
      const ptcRows = parseJsonLines(ptcProbe)
      const ptcApply = ptcRows.find((row) => row.event === 'apply')
      assert.equal(ptcApply.autoBackgroundAfterMs, 0)
      assert.equal(ptcApply.wallTimeoutEnforced, true)
      assert.equal(ptcRows.some((row) => row.event === 'run-backgrounded' || row.event === 'run-background-result'), false)
      const inlineResult = ptcRows.find((row) => row.event === 'run-result')
      assert.ok(inlineResult)
      assert.equal(inlineResult.ok, true)
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.poolAfter.disposed, true)
      recordPass('Step 5D autoBackgroundAfterMs=0 disable', 'disabled config kept original inline blocking behavior (no background handle, no wake, wall timeout declaration retained)')
    }

    // ---- in-process unload while a background run is active ----
    {
      const logFile = join(homeDir, 'step5d-unload-llm.jsonl')
      const fixtureProbe = join(homeDir, 'step5d-unload-fixture.jsonl')
      const ptcProbe = join(homeDir, 'step5d-unload-ptc.jsonl')
      const asyncProbe = join(homeDir, 'step5d-unload-async.jsonl')
      const patch = patchYaml({
        rows: [
          llmRow(logFile, 'ptc-bg-unload'),
          freezeRow(join(homeDir, 'step5d-unload-freeze.jsonl')),
          asyncRow(asyncProbe),
          fixtureBgRow(fixtureProbe, {
            mountPtc: true,
            unloadPtcAfterBackground: true,
            ptcProbeFile: ptcProbe,
            autoBackgroundAfterMs: 150,
            timeoutMs: 5000,
            memoryLimitBytes: 16 * 1024 * 1024,
          }),
        ],
      })
      const run = runHeadless(homeDir, 'step5d-unload.yml', patch, ['ptc unload background task'])
      assertRunOk(run, 'ptc-bg-unload-continued')
      const calls = mainCalls(logFile)
      assert.ok(calls.length >= 2)
      assert.equal(calls[0].tools.some((tool) => tool.name === 'run_code'), true)
      assert.equal(calls[1].tools.some((tool) => tool.name === 'run_code'), false,
        'after in-process unload the native tool schemas return (no run_code)')
      const fixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(fixtureRows.find((row) => row.kind === 'ptc-mounted'))
      const unloaded = fixtureRows.find((row) => row.kind === 'ptc-unloaded-after-background')
      assert.ok(unloaded, 'fixture unloaded PTC right after the background handle result')
      assert.equal(unloaded.monitorsAfter.monitors, 0)
      assert.equal(unloaded.monitorsAfter.timers, 0)
      assert.equal(unloaded.monitorsAfter.waiters, 0)
      assert.equal(unloaded.trackedJobs, 0, 'no orphan monitor/job remains after unload')
      const slowAborted = fixtureRows.find((row) => row.kind === 'slow-aborted')
      assert.ok(slowAborted, 'unload aborts the active background sandbox and nested tool')
      assert.equal(fixtureRows.some((row) => row.kind === 'slow-done'), false)
      assert.equal(fixtureRows.filter((row) => row.kind === 'wake-message').length, 0, 'unload cancel stays silent')
      const monitorEvents = fixtureRows.filter((row) => row.kind === 'plugin-record' && row.type === 'plugin:async/monitor-event')
      assert.equal(monitorEvents.length, 1)
      assert.equal(monitorEvents[0].data.eventKind, 'cancelled')
      const ptcRows = parseJsonLines(ptcProbe)
      const ptcDispose = ptcRows.find((row) => row.event === 'dispose')
      assert.ok(ptcDispose)
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.backgroundBefore.backgrounds, 1)
      assert.equal(ptcDispose.background.backgrounds, 0)
      assert.equal(ptcDispose.poolAfter.disposed, true)
      const asyncRows = parseJsonLines(asyncProbe)
      const finalized = asyncRows.find((row) => row.event === 'monitor-finalized')
      assert.ok(finalized)
      assert.equal(finalized.status, 'cancelled')
      const asyncDispose = asyncRows.find((row) => row.event === 'dispose')
      assert.equal(asyncDispose.after.monitors.monitors, 0)
      assert.equal(asyncDispose.after.monitors.timers, 0)
      recordPass('Step 5D in-process unload cleanup', 'unload during active background cancelled monitor silently, aborted sandbox/nested tool, removed jobs/timers, and restored native tool view')
    }

    console.log('SUMMARY: ' + String(results.length) + ' checks passed')
  } finally {
    if (!keep) rmSync(homeDir, { recursive: true, force: true })
    else console.log('kept DSH_HOME at ' + homeDir)
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
