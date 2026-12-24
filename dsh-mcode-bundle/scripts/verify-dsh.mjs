#!/usr/bin/env node
/**
 * Isolated real-dsh verification for maximinke Steps 0-4.
 *
 * Creates a temporary DSH_HOME with a headless profile, links the bundle's
 * packages into that profile's node_modules, mounts the deterministic
 * @dsh-fixture/verify-llm adapter, runs the real dsh CLI, asserts observable
 * results, and removes the temporary home afterwards. The user's $HOME/.dsh
 * profile and settings are never read or changed.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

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
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@dsh-fixture/verify-probe', join(bundleRoot, 'tests', 'fixtures', 'verify-probe'))
  linkPackage(profileDir, '@dsh-fixture/verify-ptc-toggle', join(bundleRoot, 'tests', 'fixtures', 'verify-ptc-toggle'))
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
    lines.push(
      '- id: compaction-basic',
      '  config:',
      '    auto: false',
    )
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

function fixtureRow(logFile, scenario, extra = {}) {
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

function runHeadless(homeDir, overlayName, patchText, args, options = {}) {
  const overlayPath = join(homeDir, overlayName)
  writeFileSync(overlayPath, patchText)
  const result = spawnSync(DSH_BIN, ['--profile', 'headless', '--patch', overlayPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: homeDir },
    timeout: 180_000,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  })
  if (result.error) throw result.error
  return result
}

function createFiveFileWorkspace(homeDir) {
  const workspace = join(homeDir, 'ptc-workspace')
  mkdirSync(workspace, { recursive: true })
  for (let fileNumber = 1; fileNumber <= 5; fileNumber += 1) {
    const lines = Array.from({ length: fileNumber }, (_value, index) => 'file' + String(fileNumber) + ' line ' + String(index + 1))
    writeFileSync(join(workspace, 'file' + String(fileNumber) + '.txt'), lines.join('\n') + '\n')
  }
  return workspace
}

function toolMessageText(messages) {
  const texts = []
  for (const message of messages ?? []) {
    if (message?.role !== 'tool') continue
    for (const block of message.content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text)
    }
  }
  return texts.join('\n')
}

function approxTokensOf(entry) {
  return Number.isFinite(entry.approxTokens) && entry.approxTokens > 0
    ? entry.approxTokens
    : Math.max(1, Math.ceil(JSON.stringify({ messages: entry.messages ?? [], tools: entry.tools ?? [] }).length / 4))
}


function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => JSON.parse(line))
}

const results = []

function record(name, detail) {
  results.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs', 'design.md')), 'script must run inside maximinke repository')
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const homeDir = mkdtempSync(join(tmpdir(), 'maximinke-dsh-'))
  setupProfile(homeDir)
  console.log('isolated DSH_HOME: ' + homeDir)

  try {
    // ---- Step 0: shell apply/dispose and patch off ----
    {
      const probeFile = join(homeDir, 'shell-probe.jsonl')
      const logFile = join(homeDir, 'step0-llm.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(logFile, 'ping'),
        { id: 'shell', name: 'dsh-plugin-shell', config: { probeFile } },
      ] })
      const run = runHeadless(homeDir, 'step0-on.yml', patch, ['ping'])
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout.trim(), 'pong')
      const probe = parseJsonLines(probeFile)
      const events = probe.filter(entry => entry.plugin === 'dsh-plugin-shell').map(entry => entry.event)
      assert.deepEqual(events, ['apply', 'dispose'])
      record('Step 0 shell mount', 'real dsh --profile headless returned pong; probe=apply,dispose')
    }
    {
      const probeFile = join(homeDir, 'shell-probe-off.jsonl')
      const logFile = join(homeDir, 'step0-off-llm.jsonl')
      const patch = patchYaml({ rows: [fixtureRow(logFile, 'ping')] })
      const run = runHeadless(homeDir, 'step0-off.yml', patch, ['ping'])
      assert.equal(run.status, 0, run.stderr)
      assert.equal(run.stdout.trim(), 'pong')
      assert.equal(existsSync(probeFile), false, 'probe file must not exist when shell row is absent')
      record('Step 0 shell disabled', 'headless started and returned pong with the shell entry absent')
    }

    if (process.env.MINKE_STEP0_ONLY === '1') return

    // ---- Step 1: compactor trigger, projection record, fork/replay, uninstall replay ----
    {
      const seedLog = join(homeDir, 'step1-seed-llm.jsonl')
      const continueLog = join(homeDir, 'step1-continue-llm.jsonl')
      const eventLog = join(homeDir, 'step1-probe.jsonl')
      const compactorProbe = join(homeDir, 'step1-compactor-probe.jsonl')
      const compactorConfig = {
        reserveTokens: 1,
        safetyMargin: 1,
        maxSummaryTokens: 0,
        contextWindowFallback: 128000,
        enabled: true,
        probeFile: compactorProbe,
      }
      const modelConfig = { contextWindow: 160, defaultMaxTokens: 20, reportedInputTokens: 400 }

      const seedPatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(seedLog, 'compaction-seed', modelConfig),
          { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: eventLog, forkCheckTurn: 2 } },
          { id: 'compactor', name: 'dsh-plugin-compactor', config: compactorConfig },
        ],
      })
      const seedRun = runHeadless(homeDir, 'step1-seed.yml', seedPatch, ['seed task'])
      assert.equal(seedRun.status, 0, seedRun.stderr)
      assert.match(seedRun.stdout, /seed answer/)
      const seedMain = parseJsonLines(seedLog).find(entry => entry.purpose === null)
      assert.ok(seedMain?.sessionId, 'seed request must identify its session')
      const sessionId = seedMain.sessionId

      const continuePatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(continueLog, 'compaction-continue', modelConfig),
          { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: eventLog, forkCheckTurn: 2 } },
          { id: 'compactor', name: 'dsh-plugin-compactor', config: compactorConfig },
        ],
      })
      const continueRun = runHeadless(homeDir, 'step1-continue.yml', continuePatch, ['--session-id', sessionId, 'continue task'])
      assert.equal(continueRun.status, 0, continueRun.stderr)
      assert.match(continueRun.stdout, /continued after compaction/)

      const compacted = parseJsonLines(compactorProbe).filter(entry => entry.event === 'compacted')
      assert.equal(compacted.length, 1, 'small reserveTokens must trigger exactly one compaction')
      assert.equal(compacted[0].recordType, 'plugin:compactor/compaction-committed')
      assert.equal(compacted[0].logicalEvent, 'compactor/compaction-committed')
      assert.equal(compacted[0].projectionSummaryPresent, true)
      assert.equal(compacted[0].projectionCutSeq, compacted[0].shadowedRange.end)
      assert.ok(compacted[0].tokensBefore > 0)
      const continueCalls = parseJsonLines(continueLog)
      const compactionCall = continueCalls.find(entry => entry.purpose === 'compaction')
      assert.ok(compactionCall, 'compactor must call ctx.llm.stream with purpose compaction')
      const compactionControl = JSON.stringify(compactionCall.messages)
      assert.match(compactionControl, /actually succeeded/)
      assert.match(compactionControl, /tried and failed \(dead ends\)/)

      const continueMain = continueCalls.find(entry => entry.purpose === null)
      assert.ok(continueMain, 'continue run must issue a main model request')
      assert.ok(continueMain.messages.some(message => ['compact-checkpoint', 'compaction'].includes(message.source?.kind)),
        'replacement checkpoint user message must enter the model request')
      const continueRequestBytes = JSON.stringify(continueMain.messages)
      assert.match(continueRequestBytes, /<compaction-summary>/)
      assert.match(continueRequestBytes, /dead end/)
      assert.doesNotMatch(continueRequestBytes, /deterministic history payload/,
        'shadowed seed history must not enter the compacted model request')

      const eventRows = parseJsonLines(eventLog)
      const recordEvent = eventRows.find(entry => entry.kind === 'session-event' && entry.type === 'plugin:compactor/compaction-committed')
      assert.ok(recordEvent, 'ignorable compaction record must be published on the session event feed')
      assert.equal(recordEvent.ignorable, true)
      const forkRow = eventRows.find(entry => entry.kind === 'fork' && entry.turn === 2)
      assert.ok(forkRow, 'turn-stopping fork check must run')
      assert.equal(forkRow.messagesEqual, true)
      assert.equal(forkRow.headerEqual, true)
      assert.equal(forkRow.toolHistoryEqual, true)
      const run2Stop = eventRows.filter(entry => entry.kind === 'turn-stopping' && entry.turn === 2).at(-1)
      assert.ok(run2Stop)
      assert.ok(run2Stop.eventTypes.includes('compaction/summary'))
      assert.ok(run2Stop.eventTypes.includes('plugin:compactor/compaction-committed'))
      assert.ok(run2Stop.userTexts.includes('seed task'))
      assert.ok(run2Stop.assistantTextLengths.some(length => length > 500))
      record('Step 1 compactor', 'reserveTokens=1 triggered 1 compaction; record ignored=true; fork/replay equal')

      const replayLog = join(homeDir, 'step1-replay-llm.jsonl')
      const replayProbe = join(homeDir, 'step1-replay-probe.jsonl')
      const offPatch = patchYaml({
        disableBasicCompaction: true,
        rows: [
          fixtureRow(replayLog, 'compaction-continue', modelConfig),
          { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: replayProbe } },
        ],
      })
      const replayRun = runHeadless(homeDir, 'step1-off.yml', offPatch, ['--session-id', sessionId, 'third task'])
      assert.equal(replayRun.status, 0, replayRun.stderr)
      assert.match(replayRun.stdout, /continued after compaction/)
      const replayMain = parseJsonLines(replayLog).find(entry => entry.purpose === null)
      assert.ok(replayMain, 'replay run must issue a main request')
      assert.equal(
        JSON.stringify(replayMain.messages.slice(0, continueMain.messages.length)),
        JSON.stringify(continueMain.messages),
        'cold replay without the plugin must rebuild the exact compacted request prefix',
      )
      assert.ok(replayMain.messages.some(message => ['compact-checkpoint', 'compaction'].includes(message.source?.kind)))
      const replayRows = parseJsonLines(replayProbe)
      const replayStop = replayRows.filter(entry => entry.kind === 'turn-stopping' && entry.turn === 3).at(-1)
      assert.ok(replayStop)
      assert.ok(replayStop.eventTypes.includes('plugin:compactor/compaction-committed'))
      assert.ok(replayStop.userTexts.includes('seed task'), 'raw original user history must remain in the log')
      assert.ok(replayStop.assistantTextLengths.some(length => length > 500), 'raw original assistant history must remain in the log')
      record('Step 1 uninstall/replay', 'without compactor entry the persisted session loads and rebuilds the same compacted request; raw history intact')
    }

    if (process.env.MINKE_STEP1_ONLY === '1') return

    // ---- Step 2: Turn prefix freeze, mid-Turn hot plug buffering, next-turn refresh, disposer cleanup ----
    {
      const prefixLog = join(homeDir, 'step2-prefix-llm.jsonl')
      const probeLog = join(homeDir, 'step2-probe.jsonl')
      const freezeProbe = join(homeDir, 'step2-freeze-probe.jsonl')
      const prefixPatch = patchYaml({
        rows: [
          fixtureRow(prefixLog, 'prefix', { contextWindow: 128000, defaultMaxTokens: 4096 }),
          {
            id: 'prefix-freeze',
            name: 'dsh-plugin-prefix-freeze',
            config: { enabled: true, probeFile: freezeProbe },
          },
          {
            id: 'verify-probe',
            name: '@dsh-fixture/verify-probe',
            config: {
              logFile: probeLog,
              hotLoadTurn: 1,
              hotLoadAtStep: 2,
              hotToolName: 'hot_tool',
              followupAfterTurn: 1,
              followupText: 'next turn task',
            },
          },
        ],
      })
      const run = runHeadless(homeDir, 'step2-prefix.yml', prefixPatch, ['prefix task'])
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /prefix-turn-finished/)

      const mainCalls = parseJsonLines(prefixLog).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 4, 'expected 3 steps in turn 1 plus 1 step in turn 2')
      const turn1Calls = mainCalls.slice(0, 3)
      const turn2Call = mainCalls[3]
      const toolsBytes = turn1Calls.map(entry => JSON.stringify(entry.tools))
      assert.equal(toolsBytes[1], toolsBytes[0], 'step 2 tool definitions must match step 1 byte for byte')
      assert.equal(toolsBytes[2], toolsBytes[0], 'step 3 tool definitions must match step 1 byte for byte')
      const systemBytes = turn1Calls.map(entry => JSON.stringify(entry.messages[0]))
      assert.equal(systemBytes[1], systemBytes[0], 'step 2 system prompt must match step 1 byte for byte')
      assert.equal(systemBytes[2], systemBytes[0], 'step 3 system prompt must match step 1 byte for byte')
      for (const entry of turn1Calls) {
        assert.equal(entry.tools.some(tool => tool.name === 'hot_tool'), false,
          'hot-loaded tool must stay hidden during the rest of turn 1')
      }
      assert.equal(turn2Call.tools.some(tool => tool.name === 'hot_tool'), true,
        'hot-loaded tool must enter the frozen view at the next turn boundary')
      assert.ok(turn2Call.tools.length > turn1Calls[0].tools.length)

      const probeRows = parseJsonLines(probeLog)
      const hotLoad = probeRows.find(entry => entry.kind === 'hot-load')
      assert.ok(hotLoad, 'probe must hot-load a Cordis tool plugin during turn 1 step 2')
      assert.equal(hotLoad.turn, 1)
      assert.equal(hotLoad.step, 2)
      assert.ok(probeRows.some(entry => entry.kind === 'followup' && entry.turn === 1))
      const preSteps = probeRows.filter(entry => entry.kind === 'pre-step')
      assert.ok(preSteps.length >= 4)
      const turn1Step3 = preSteps.find(entry => entry.turn === 1 && entry.step === 3)
      assert.ok(turn1Step3)
      assert.equal(turn1Step3.snapshotTurn, 1, 'turn 1 snapshot must persist through step 3')
      assert.equal(turn1Step3.snapshotToolCount, turn1Calls[0].tools.length)
      const turn2Step1 = preSteps.find(entry => entry.turn === 2 && entry.step === 1)
      assert.ok(turn2Step1)
      assert.equal(turn2Step1.snapshotTurn, 2, 'turn 2 must refresh its own snapshot')
      assert.equal(turn2Step1.snapshotToolCount, turn2Call.tools.length)

      const freezeRows = parseJsonLines(freezeProbe)
      const snapshots = freezeRows.filter(entry => entry.event === 'snapshot')
      assert.equal(snapshots.length, 2, 'one snapshot per turn')
      assert.equal(snapshots[0].turn, 1)
      assert.equal(snapshots[0].toolNames.includes('hot_tool'), false)
      assert.equal(snapshots[1].turn, 2)
      assert.equal(snapshots[1].toolNames.includes('hot_tool'), true)
      assert.ok(freezeRows.some(entry => entry.event === 'release' && entry.reason === 'turn-start'))
      const disposeRow = freezeRows.find(entry => entry.event === 'dispose')
      assert.ok(disposeRow, 'prefix-freeze disposer must run')
      assert.equal(disposeRow.remainingSnapshots, 0, 'disposer must clear the frozen snapshot Map')
      assert.equal(disposeRow.remainingPending, 0, 'disposer must clear pending presentations')
      record('Step 2 prefix-freeze', 'turn 1 steps 1-3 byte-identical prefixes; hot tool hidden until turn 2; disposer cleared snapshot map')
    }
    if (process.env.MINKE_STEP2_ONLY === '1') return

    const fiveFileWorkspace = createFiveFileWorkspace(homeDir)
    const ptcRow = (probeFile, extra = {}) => ({
      id: 'ptc-quickjs',
      name: 'dsh-plugin-ptc-quickjs',
      config: {
        enabled: true,
        probeFile,
        timeoutMs: 3000,
        memoryLimitBytes: 16 * 1024 * 1024,
        ...extra,
      },
    })
    const freezeRow = freezeProbe => ({
      id: 'prefix-freeze',
      name: 'dsh-plugin-prefix-freeze',
      config: { enabled: true, probeFile: freezeProbe },
    })
    const toolSearchRow = (searchProbe, extra = {}) => ({
      id: 'tool-search',
      name: 'dsh-plugin-tool-search',
      config: {
        enabled: true,
        probeFile: searchProbe,
        minTools: 64,
        schemaWindowRatio: 0.15,
        contextWindowFallback: 128000,
        topKDefault: 5,
        topKMax: 20,
        ...extra,
      },
    })

    // ---- Step 3a: one run_code reads five files, compared with native sequential reads ----
    {
      const ptcLog = join(homeDir, 'step3-five-ptc-llm.jsonl')
      const nativeLog = join(homeDir, 'step3-five-native-llm.jsonl')
      const ptcProbe = join(homeDir, 'step3-five-ptc-probe.jsonl')
      const eventProbe = join(homeDir, 'step3-five-events.jsonl')
      const freezeProbe = join(homeDir, 'step3-five-freeze.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(ptcLog, 'ptc-five-files'),
        freezeRow(freezeProbe),
        ptcRow(ptcProbe),
        { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: eventProbe } },
      ] })
      const run = runHeadless(homeDir, 'step3-five-ptc.yml', patch, ['read 5 files and count lines'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /ptc-five-files-finished/)
      const mainCalls = parseJsonLines(ptcLog).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 2, 'PTC five-file task takes one run_code call plus the final answer')
      const sessionId = mainCalls[0].sessionId
      assert.ok(sessionId)
      for (const call of mainCalls) {
        assert.equal(call.tools.length, 1, 'folded view exposes only run_code as a top-level tool')
        assert.equal(call.tools[0].name, 'run_code')
        assert.match(call.tools[0].description, /Available tool bindings/)
        assert.match(call.tools[0].description, /"read": \(args: \{/)
        assert.match(call.tools[0].description, /"write": \(args: \{/)
        assert.match(call.tools[0].description, /"bash": \(args: \{/)
        assert.doesNotMatch(JSON.stringify(call.tools[0].parameters), /"file_path"/)
      }
      const runCodeReplies = mainCalls.filter(call => call.reply?.kind === 'tool' && call.reply.name === 'run_code')
      assert.equal(runCodeReplies.length, 1, 'task must complete with exactly one run_code model call')
      const toolText = toolMessageText(mainCalls[1].messages)
      assert.match(toolText, /"totalLines":\s*15/)
      assert.match(toolText, /"perFile":\[1,2,3,4,5\]/)
      assert.equal(JSON.stringify(mainCalls[1].tools), JSON.stringify(mainCalls[0].tools),
        'run_code tool view must stay byte-identical across steps of the Turn')
      assert.equal(JSON.stringify(mainCalls[1].messages[0]), JSON.stringify(mainCalls[0].messages[0]),
        'system prompt must stay byte-identical across steps with prefix-freeze mounted')

      const ptcRows = parseJsonLines(ptcProbe)
      const nestedDispatches = ptcRows.filter(row => row.event === 'nested-dispatch' && row.toolName === 'read')
      const nestedResults = ptcRows.filter(row => row.event === 'nested-result' && row.toolName === 'read')
      assert.equal(nestedDispatches.length, 5, 'five nested read calls must be dispatched')
      assert.equal(nestedResults.length, 5)
      assert.ok(nestedResults.every(row => row.ok === true && row.isError === false))
      const viewSnapshots = ptcRows.filter(row => row.event === 'view-snapshot' && row.sessionId !== null)
      assert.ok(viewSnapshots.length >= 1)
      assert.ok(viewSnapshots[0].toolCount >= 20, 'native tool set must be folded into run_code')
      assert.ok(viewSnapshots[0].descriptionChars < viewSnapshots[0].baselineJsonSchemaChars,
        'compact folded description should be smaller than raw visible tool JSON Schemas: ' +
        String(viewSnapshots[0].descriptionChars) + ' vs ' + String(viewSnapshots[0].baselineJsonSchemaChars))
      const ptcDispose = ptcRows.find(row => row.event === 'dispose')
      assert.ok(ptcDispose, 'ptc plugin disposer must run')
      assert.equal(ptcDispose.remainingActiveRuns, 0)
      assert.equal(ptcDispose.remainingViews, 0)
      assert.equal(ptcDispose.remainingStaged, 0)
      assert.equal(ptcDispose.poolAfter.disposed, true)
      assert.equal(ptcDispose.poolAfter.finishedRuns, 1)

      const eventRows = parseJsonLines(eventProbe)
      const readCallIds = new Set(nestedDispatches.map(row => row.callId))
      for (const kind of ['tools-pre-execute', 'tools-post-execute', 'tools-result']) {
        const matched = eventRows.filter(row => row.kind === kind && row.toolName === 'read' && readCallIds.has(row.callId))
        assert.equal(matched.length, 5, 'all five nested read calls must traverse ' + kind)
      }
      const freezeRows = parseJsonLines(freezeProbe)
      const freezeSnapshots = freezeRows.filter(row => row.event === 'snapshot')
      assert.ok(freezeSnapshots.length >= 1)
      assert.equal(freezeSnapshots[0].toolCount, 1)
      assert.deepEqual(freezeSnapshots[0].toolNames, ['run_code'])
      const freezeDispose = freezeRows.find(row => row.event === 'dispose')
      assert.ok(freezeDispose)
      assert.equal(freezeDispose.remainingSnapshots, 0)

      const nativePatch = patchYaml({ rows: [fixtureRow(nativeLog, 'native-five-files')] })
      const nativeRun = runHeadless(homeDir, 'step3-five-native.yml', nativePatch, ['read 5 files and count lines'], { cwd: fiveFileWorkspace })
      assert.equal(nativeRun.status, 0, nativeRun.stderr)
      assert.match(nativeRun.stdout, /native-five-files-finished/)
      const nativeCalls = parseJsonLines(nativeLog).filter(entry => entry.purpose === null)
      assert.equal(nativeCalls.length, 6, 'native sequential task takes five read calls plus the final answer')
      const nativeToolReplies = nativeCalls.filter(call => call.reply?.kind === 'tool' && call.reply.name === 'read')
      assert.equal(nativeToolReplies.length, 5)
      const nativeReadTool = nativeCalls[0].tools.find(tool => tool.name === 'read')
      assert.ok(nativeReadTool, 'native run exposes read tool with JSON Schema')
      assert.equal(nativeReadTool.parameters.type, 'object')
      assert.ok(nativeReadTool.parameters.properties?.file_path)
      assert.equal(nativeCalls[0].tools.some(tool => tool.name === 'run_code'), false)
      const ptcApproxTokens = mainCalls.reduce((sum, entry) => sum + approxTokensOf(entry), 0)
      const nativeApproxTokens = nativeCalls.reduce((sum, entry) => sum + approxTokensOf(entry), 0)
      assert.ok(ptcApproxTokens < nativeApproxTokens,
        'PTC single run_code task must use fewer approximate request tokens than native sequential reads')
      assert.ok(mainCalls.length < nativeCalls.length)
      record('Step 3 PTC five files',
        'ptc requests=' + String(mainCalls.length) + ' approxTokens=' + String(ptcApproxTokens) + ' run_code calls=1; ' +
        'native requests=' + String(nativeCalls.length) + ' approxTokens=' + String(nativeApproxTokens) + ' read calls=5; ' +
        'prefix-freeze stable; nested pipeline pre/post/result=5 each; pool disposed')
    }

    // ---- Step 3b: protected path write inside run_code reaches ctx.approval ----
    {
      const protectedDir = join(homeDir, 'protected-outside')
      mkdirSync(protectedDir, { recursive: true })
      const protectedPath = join(protectedDir, 'secret.txt')
      const log = join(homeDir, 'step3-protected-llm.jsonl')
      const ptcProbe = join(homeDir, 'step3-protected-ptc-probe.jsonl')
      const eventProbe = join(homeDir, 'step3-protected-events.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(log, 'ptc-protected-write', { protectedPath }),
        freezeRow(join(homeDir, 'step3-protected-freeze.jsonl')),
        ptcRow(ptcProbe),
        { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: eventProbe } },
      ] })
      const run = runHeadless(homeDir, 'step3-protected.yml', patch, ['write a protected path'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /ptc-protected-write-finished/)
      const mainCalls = parseJsonLines(log).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 2)
      assert.equal(mainCalls[0].tools.length, 1)
      assert.equal(mainCalls[0].reply.name, 'run_code')
      const toolText = toolMessageText(mainCalls[1].messages)
      assert.match(toolText, /"ok":false/)
      assert.match(toolText, /approval|unavailable|rejected|escalation/i)
      assert.equal(existsSync(protectedPath), false, 'protected path must not be written when approval denies')

      const ptcRows = parseJsonLines(ptcProbe)
      const nestedDispatch = ptcRows.find(row => row.event === 'nested-dispatch' && row.toolName === 'write')
      assert.ok(nestedDispatch, 'write attempt inside run_code must enter nested dispatch')
      const nestedResult = ptcRows.find(row => row.event === 'nested-result' && row.toolName === 'write')
      assert.ok(nestedResult)
      assert.equal(nestedResult.isError, true)
      assert.equal(nestedResult.ok, false)
      const dispose = ptcRows.find(row => row.event === 'dispose')
      assert.ok(dispose)
      assert.equal(dispose.poolAfter.disposed, true)
      assert.equal(dispose.remainingActiveRuns, 0)

      const eventRows = parseJsonLines(eventProbe)
      const asked = eventRows.filter(row => row.kind === 'session-event' && row.type === 'approval/asked')
      const decided = eventRows.filter(row => row.kind === 'session-event' && row.type === 'approval/decided')
      assert.ok(asked.length >= 1, 'approval/asked must be logged for the protected write')
      assert.ok(decided.length >= 1, 'approval/decided must be logged for the protected write')
      assert.ok(asked.some(row => row.approvalToolName === 'write'))
      assert.ok(decided.every(row => ['unavailable', 'rejected', 'cancelled'].includes(row.approvalOutcome)),
        'headless approval must fail closed, never silently allow')
      const writeCallId = nestedDispatch.callId
      for (const kind of ['tools-pre-execute', 'tools-post-execute', 'tools-result']) {
        assert.ok(eventRows.some(row => row.kind === kind && row.toolName === 'write' && row.callId === writeCallId),
          'protected write must traverse ' + kind)
      }
      record('Step 3 protected write approval',
        'approval/asked+decided logged for write, outcome failed closed, target absent, full pipeline events recorded')
    }

    // ---- Step 3c: store persistence in post-execute, replay recovery, cold uninstall restore ----
    {
      const writeLog = join(homeDir, 'step3-store-write-llm.jsonl')
      const writeProbe = join(homeDir, 'step3-store-write-probe.jsonl')
      const writeEvents = join(homeDir, 'step3-store-write-events.jsonl')
      const writePatch = patchYaml({ rows: [
        fixtureRow(writeLog, 'ptc-store-write'),
        freezeRow(join(homeDir, 'step3-store-write-freeze.jsonl')),
        ptcRow(writeProbe),
        { id: 'verify-probe', name: '@dsh-fixture/verify-probe', config: { logFile: writeEvents } },
      ] })
      const writeRun = runHeadless(homeDir, 'step3-store-write.yml', writePatch, ['store counter'], { cwd: fiveFileWorkspace })
      assert.equal(writeRun.status, 0, writeRun.stderr)
      assert.match(writeRun.stdout, /ptc-store-write-finished/)
      const writeCalls = parseJsonLines(writeLog).filter(entry => entry.purpose === null)
      assert.equal(writeCalls.length, 2)
      const storeSessionId = writeCalls[0].sessionId
      assert.ok(storeSessionId)
      assert.match(toolMessageText(writeCalls[1].messages), /41/)
      const writeProbeRows = parseJsonLines(writeProbe)
      const persisted = writeProbeRows.filter(row => row.event === 'store-persisted')
      assert.equal(persisted.length, 1, 'one run_code store commit must persist once in post-execute')
      assert.equal(persisted[0].recordType, 'plugin:ptc-quickjs/ptc-store')
      assert.equal(persisted[0].logicalEvent, 'ptc-quickjs/ptc-store')
      assert.deepEqual(persisted[0].keys, ['counter'])
      assert.equal(persisted[0].entriesCount, 1)
      assert.deepEqual(persisted[0].writes, ['counter'])
      assert.ok(persisted[0].recordSeq > 0)
      const writeRunResult = writeProbeRows.find(row => row.event === 'run-result')
      assert.equal(writeRunResult.ok, true)
      assert.deepEqual(writeRunResult.storedKeys, ['counter'])
      const writeEventRows = parseJsonLines(writeEvents)
      const stickyRecord = writeEventRows.find(row => row.kind === 'session-event' && row.type === 'plugin:ptc-quickjs/ptc-store')
      assert.ok(stickyRecord, 'ignorable plugin:ptc-quickjs/ptc-store record must be published on session events')
      assert.equal(stickyRecord.ignorable, true)
      const writeDispose = writeProbeRows.find(row => row.event === 'dispose')
      assert.equal(writeDispose.poolAfter.disposed, true)
      assert.equal(writeDispose.remainingActiveRuns, 0)

      const readLog = join(homeDir, 'step3-store-read-llm.jsonl')
      const readProbe = join(homeDir, 'step3-store-read-probe.jsonl')
      const readPatch = patchYaml({ rows: [
        fixtureRow(readLog, 'ptc-store-read'),
        freezeRow(join(homeDir, 'step3-store-read-freeze.jsonl')),
        ptcRow(readProbe),
      ] })
      const readRun = runHeadless(homeDir, 'step3-store-read.yml', readPatch, ['--session-id', storeSessionId, 'read counter'], { cwd: fiveFileWorkspace })
      assert.equal(readRun.status, 0, readRun.stderr)
      assert.match(readRun.stdout, /ptc-store-read-finished/)
      const readCalls = parseJsonLines(readLog).filter(entry => entry.purpose === null)
      assert.equal(readCalls.length, 2)
      const readToolText = toolMessageText(readCalls[1].messages)
      assert.match(readToolText, /"loaded":41/)
      assert.match(readToolText, /"next":42/)
      const readProbeRows = parseJsonLines(readProbe)
      const readRunResult = readProbeRows.find(row => row.event === 'run-result')
      assert.equal(readRunResult.ok, true)
      assert.deepEqual(readRunResult.storedKeys, [])

      const offLog = join(homeDir, 'step3-store-off-llm.jsonl')
      const offPatch = patchYaml({ rows: [fixtureRow(offLog, 'native-followup')] })
      const offRun = runHeadless(homeDir, 'step3-store-off.yml', offPatch, ['--session-id', storeSessionId, 'followup without ptc'], { cwd: fiveFileWorkspace })
      assert.equal(offRun.status, 0, offRun.stderr)
      assert.match(offRun.stdout, /native-followup-finished/)
      const offCalls = parseJsonLines(offLog).filter(entry => entry.purpose === null)
      assert.equal(offCalls.length, 1)
      const offTools = offCalls[0].tools
      assert.equal(offTools.some(tool => tool.name === 'run_code'), false, 'unloaded plugin must not expose run_code')
      const offRead = offTools.find(tool => tool.name === 'read')
      assert.ok(offRead, 'unloaded plugin must restore native read JSON Schema entry')
      assert.equal(offRead.parameters.type, 'object')
      assert.ok(offRead.parameters.properties?.file_path)
      assert.ok(offTools.length >= 10, 'full native JSON Schema tool list must be restored')
      record('Step 3 store/replay + uninstall',
        'plugin:ptc-quickjs/ptc-store ignorable record persisted in post-execute; replay loaded counter=41 -> next=42; cold run without plugin restored ' +
        String(offTools.length) + ' native JSON Schema tools and no run_code')
    }

    // ---- Step 3d: in-process unload restores native JSON Schema immediately ----
    {
      const log = join(homeDir, 'step3-toggle-llm.jsonl')
      const toggleProbe = join(homeDir, 'step3-toggle-probe.jsonl')
      const ptcProbe = join(homeDir, 'step3-toggle-ptc-probe.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(log, 'ptc-toggle'),
        freezeRow(join(homeDir, 'step3-toggle-freeze.jsonl')),
        {
          id: 'verify-ptc-toggle',
          name: '@dsh-fixture/verify-ptc-toggle',
          config: { probeFile: toggleProbe, ptcProbeFile: ptcProbe, timeoutMs: 3000, memoryLimitBytes: 16 * 1024 * 1024 },
        },
      ] })
      const run = runHeadless(homeDir, 'step3-toggle.yml', patch, ['toggle the ptc plugin'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /ptc-toggle-finished/)
      const mainCalls = parseJsonLines(log).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 2)
      assert.equal(mainCalls[0].tools.length, 1)
      assert.equal(mainCalls[0].tools[0].name, 'run_code')
      assert.equal(mainCalls[0].reply.name, 'run_code')
      assert.equal(mainCalls[1].tools.some(tool => tool.name === 'run_code'), false)
      const restoredRead = mainCalls[1].tools.find(tool => tool.name === 'read')
      assert.ok(restoredRead, 'next step after in-process unload must see native read JSON Schema')
      assert.equal(restoredRead.parameters.type, 'object')
      assert.ok(restoredRead.parameters.properties?.file_path)
      assert.ok(mainCalls[1].tools.length >= 10)
      const ptcRows = parseJsonLines(ptcProbe)
      const dispose = ptcRows.find(row => row.event === 'dispose')
      assert.ok(dispose, 'in-process unload must dispose the ptc plugin')
      assert.equal(dispose.poolAfter.disposed, true)
      assert.equal(dispose.remainingActiveRuns, 0)
      assert.equal(dispose.remainingViews, 0)
      assert.equal(dispose.poolAfter.finishedRuns, 1)
      const toggleRows = parseJsonLines(toggleProbe)
      assert.ok(toggleRows.some(row => row.kind === 'ptc-mounted'))
      const unloaded = toggleRows.find(row => row.kind === 'ptc-unloaded-after-run')
      assert.ok(unloaded, 'fixture must unload ptc plugin after the first run_code result')
      assert.equal(unloaded.fiberUid, null)
      record('Step 3 in-process unload',
        'first step tools=[run_code]; ptc plugin disposed in post-execute with pool disposed and 0 active/view; next step restored ' +
        String(mainCalls[1].tools.length) + ' native JSON Schema tools')
    }

    // ---- Step 3e: PTC folded view cooperates with prefix-freeze hot-load buffering ----
    {
      const log = join(homeDir, 'step3-freeze-hot-llm.jsonl')
      const ptcProbe = join(homeDir, 'step3-freeze-hot-ptc-probe.jsonl')
      const freezeProbe = join(homeDir, 'step3-freeze-hot-freeze.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(log, 'ptc-freeze-hot'),
        freezeRow(freezeProbe),
        ptcRow(ptcProbe),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: {
            logFile: join(homeDir, 'step3-freeze-hot-events.jsonl'),
            hotLoadTurn: 1,
            hotLoadAtStep: 2,
            hotToolName: 'hot_tool',
            followupAfterTurn: 1,
            followupText: 'next turn task',
          },
        },
      ] })
      const run = runHeadless(homeDir, 'step3-freeze-hot.yml', patch, ['freeze hot task'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /ptc-freeze-hot-finished/)
      const mainCalls = parseJsonLines(log).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 4, 'turn 1 three steps plus turn 2 one step')
      const turn1Calls = mainCalls.slice(0, 3)
      const turn2Call = mainCalls[3]
      const turn1ToolsBytes = turn1Calls.map(entry => JSON.stringify(entry.tools))
      assert.equal(turn1ToolsBytes[1], turn1ToolsBytes[0])
      assert.equal(turn1ToolsBytes[2], turn1ToolsBytes[0])
      const turn1SystemBytes = turn1Calls.map(entry => JSON.stringify(entry.messages[0]))
      assert.equal(turn1SystemBytes[1], turn1SystemBytes[0])
      assert.equal(turn1SystemBytes[2], turn1SystemBytes[0])
      for (const entry of turn1Calls) {
        assert.equal(entry.tools.length, 1)
        assert.equal(entry.tools[0].name, 'run_code')
        assert.doesNotMatch(entry.tools[0].description, /hot_tool/, 'hot tool must stay out of turn 1 run_code signatures')
      }
      assert.equal(turn2Call.tools.length, 1)
      assert.equal(turn2Call.tools[0].name, 'run_code')
      assert.match(turn2Call.tools[0].description, /hot_tool/, 'hot tool must enter the next Turn run_code signatures')
      const ptcRows = parseJsonLines(ptcProbe)
      const viewSnapshots = ptcRows.filter(row => row.event === 'view-snapshot' && row.sessionId !== null)
      assert.equal(viewSnapshots.length, 2, 'one folded view snapshot per Turn')
      assert.equal(viewSnapshots[0].toolNames.includes('hot_tool'), false)
      assert.equal(viewSnapshots[1].toolNames.includes('hot_tool'), true)
      const freezeRows = parseJsonLines(freezeProbe)
      const freezeSnapshots = freezeRows.filter(row => row.event === 'snapshot')
      assert.equal(freezeSnapshots.length, 2)
      assert.deepEqual(freezeSnapshots[0].toolNames, ['run_code'])
      assert.deepEqual(freezeSnapshots[1].toolNames, ['run_code'])
      assert.equal(freezeSnapshots[0].toolCount, 1)
      assert.equal(freezeSnapshots[1].toolCount, 1)
      const freezeDispose = freezeRows.find(row => row.event === 'dispose')
      assert.equal(freezeDispose.remainingSnapshots, 0)
      record('Step 3 freeze cooperation',
        'turn 1 steps 1-3 run_code view byte-identical and hot tool hidden; turn 2 rebuilt signatures include hot_tool; freeze snapshot/dispose cleared')
    }

    // ---- Step 4a: deferred tool search with 80 mock tools, prefix freeze and next-turn activation ----
    {
      const log = join(homeDir, 'step4-80-llm.jsonl')
      const ptcProbe = join(homeDir, 'step4-80-ptc-probe.jsonl')
      const freezeProbe = join(homeDir, 'step4-80-freeze.jsonl')
      const searchProbe = join(homeDir, 'step4-80-search-probe.jsonl')
      const eventProbe = join(homeDir, 'step4-80-events.jsonl')
      // Deliberately place ptc-quickjs before the tool-search row: the
      // toolView Consumer is attached through ctx.inject(['toolView']),
      // so the seam provider is locked upstream regardless of patch row order.
      const patch = patchYaml({ rows: [
        fixtureRow(log, 'tool-search-80'),
        freezeRow(freezeProbe),
        ptcRow(ptcProbe),
        toolSearchRow(searchProbe),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: {
            logFile: eventProbe,
            mockToolCount: 80,
            followupAfterTurn: 1,
            followupText: 'search next turn marker',
          },
        },
      ] })
      const run = runHeadless(homeDir, 'step4-80.yml', patch, ['tool search 80 tools'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /tool-search-next-turn-finished/)
      const mainCalls = parseJsonLines(log).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 5, 'turn 1 three steps plus turn 2 two steps')
      const sessionId = mainCalls[0].sessionId
      assert.ok(sessionId)
      const turn1Calls = mainCalls.slice(0, 3)
      const turn2Calls = mainCalls.slice(3, 5)
      for (const entry of [...turn1Calls, ...turn2Calls]) {
        assert.equal(entry.tools.length, 1, 'folded view still exposes only run_code as a top-level tool')
        assert.equal(entry.tools[0].name, 'run_code')
      }
      const turn1ToolsBytes = turn1Calls.map(entry => JSON.stringify(entry.tools))
      assert.equal(turn1ToolsBytes[1], turn1ToolsBytes[0], 'turn 1 step 2 tool view must stay byte-identical after a search hit')
      assert.equal(turn1ToolsBytes[2], turn1ToolsBytes[0], 'turn 1 step 3 tool view must stay byte-identical after a search hit')
      const turn1SystemBytes = turn1Calls.map(entry => JSON.stringify(entry.messages[0]))
      assert.equal(turn1SystemBytes[1], turn1SystemBytes[0])
      assert.equal(turn1SystemBytes[2], turn1SystemBytes[0])
      const turn2ToolsBytes = turn2Calls.map(entry => JSON.stringify(entry.tools))
      assert.equal(turn2ToolsBytes[1], turn2ToolsBytes[0], 'turn 2 step 2 tool view must stay byte-identical')
      for (const entry of turn1Calls) {
        assert.match(entry.tools[0].description, /search_tools/, 'turn 1 folded view exposes the search gateway')
        assert.doesNotMatch(entry.tools[0].description, /fixture_tool_42/,
          'unactivated mock tool must stay out of the turn 1 run_code signatures')
      }
      for (const entry of turn2Calls) {
        assert.match(entry.tools[0].description, /fixture_tool_42/,
          'search hit must enter the next Turn run_code signatures')
      }
      const step2ToolText = toolMessageText(turn1Calls[2].messages)
      assert.match(step2ToolText, /"availableInCurrentTurn":false/,
        'search hit must not become callable in the current Turn')
      const finalToolText = toolMessageText(turn2Calls[1].messages)
      assert.match(finalToolText, /"activated":true/, 'search hit becomes callable in the next Turn')
      const searchFirstDescriptionChars = turn1Calls[0].tools[0].description.length
      const searchFirstToolsBytes = JSON.stringify(turn1Calls[0].tools).length

      const searchRows = parseJsonLines(searchProbe)
      const viewTransforms = searchRows.filter(row => row.event === 'view-transform')
      assert.ok(viewTransforms.length >= 2, 'one provider transform per Turn view build')
      assert.equal(viewTransforms[0].selectedCount, 1)
      assert.deepEqual(viewTransforms[0].selectedTools, ['search_tools'])
      assert.equal(viewTransforms[0].triggeredBy, 'tool-count')
      assert.ok(viewTransforms[0].toolCount > 64, 'threshold sees the full visible catalog')
      const laterTransform = viewTransforms.at(-1)
      assert.ok(laterTransform.selectedTools.includes('fixture_tool_42'))
      assert.ok(laterTransform.selectedTools.includes('search_tools'))
      assert.equal(laterTransform.selectedCount, 2)
      const activationPersisted = searchRows.filter(row => row.event === 'activation-persisted')
      assert.equal(activationPersisted.length, 1, 'one search hit commit must persist once in post-execute')
      assert.equal(activationPersisted[0].recordType, 'plugin:tool-search/tool-activation')
      assert.equal(activationPersisted[0].logicalEvent, 'tool-search/tool-activation')
      assert.deepEqual(activationPersisted[0].activeTools, ['fixture_tool_42'])
      assert.deepEqual(activationPersisted[0].added, ['fixture_tool_42'])
      assert.ok(activationPersisted[0].recordSeq > 0)
      const searchDispose = searchRows.find(row => row.event === 'dispose')
      assert.ok(searchDispose, 'tool-search disposer must run')
      assert.equal(searchDispose.remainingProviders, 0)
      assert.equal(searchDispose.remainingCatalogs, 0)
      assert.equal(searchDispose.remainingPending, 0)
      const eventRows = parseJsonLines(eventProbe)
      const activationEvent = eventRows.find(row => row.kind === 'session-event' && row.type === 'plugin:tool-search/tool-activation')
      assert.ok(activationEvent, 'ignorable plugin:tool-search/tool-activation record must be published on session events')
      assert.equal(activationEvent.ignorable, true)

      const ptcRows = parseJsonLines(ptcProbe)
      const viewSnapshots = ptcRows.filter(row => row.event === 'view-snapshot' && row.sessionId === sessionId)
      assert.ok(viewSnapshots.length >= 2, 'one folded view snapshot per Turn')
      assert.equal(viewSnapshots[0].seamApplied, true)
      assert.ok(viewSnapshots[0].seamProviderIds.includes('tool-search'))
      assert.deepEqual(viewSnapshots[0].toolNames, ['search_tools'])
      assert.ok(viewSnapshots[0].rawToolCount > 64)
      assert.ok(viewSnapshots.at(-1).toolNames.includes('fixture_tool_42'))
      assert.equal(viewSnapshots.at(-1).toolCount, 2)
      const ptcDispose = ptcRows.find(row => row.event === 'dispose')
      assert.equal(ptcDispose.remainingViews, 0)
      assert.equal(ptcDispose.poolAfter.disposed, true)

      const freezeRows = parseJsonLines(freezeProbe)
      const freezeSnapshots = freezeRows.filter(row => row.event === 'snapshot')
      assert.ok(freezeSnapshots.length >= 2)
      for (const snapshot of freezeSnapshots) {
        assert.deepEqual(snapshot.toolNames, ['run_code'])
        assert.equal(snapshot.toolCount, 1)
      }
      assert.equal(freezeRows.find(row => row.event === 'dispose').remainingSnapshots, 0)

      // Baseline: same 80 mock tools and PTC, without tool-search mounted.
      const baselineLog = join(homeDir, 'step4-baseline-llm.jsonl')
      const baselinePtcProbe = join(homeDir, 'step4-baseline-ptc-probe.jsonl')
      const baselinePatchText = patchYaml({ rows: [
        fixtureRow(baselineLog, 'tool-search-baseline'),
        freezeRow(join(homeDir, 'step4-baseline-freeze.jsonl')),
        ptcRow(baselinePtcProbe),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: { logFile: join(homeDir, 'step4-baseline-events.jsonl'), mockToolCount: 80 },
        },
      ] })
      const baselineRun = runHeadless(homeDir, 'step4-baseline.yml', baselinePatchText, ['tool search baseline'], { cwd: fiveFileWorkspace })
      assert.equal(baselineRun.status, 0, baselineRun.stderr)
      assert.match(baselineRun.stdout, /tool-search-baseline-finished/)
      const baselineCalls = parseJsonLines(baselineLog).filter(entry => entry.purpose === null)
      assert.equal(baselineCalls.length, 1)
      const baselineTools = baselineCalls[0].tools
      assert.equal(baselineTools.length, 1)
      assert.equal(baselineTools[0].name, 'run_code')
      assert.match(baselineTools[0].description, /fixture_tool_42/)
      const baselineDescriptionChars = baselineTools[0].description.length
      const baselineToolsBytes = JSON.stringify(baselineTools).length
      assert.ok(baselineDescriptionChars > searchFirstDescriptionChars + 2000,
        'deferred tool search must keep the folded TS signature volume constant-level: ' +
        String(searchFirstDescriptionChars) + ' vs baseline ' + String(baselineDescriptionChars))
      assert.ok(baselineToolsBytes > searchFirstToolsBytes + 2000)

      // Constant-level check: 160 mock tools produce the same first-Turn folded view as 80.
      const log160 = join(homeDir, 'step4-160-llm.jsonl')
      const searchProbe160 = join(homeDir, 'step4-160-search-probe.jsonl')
      const patch160 = patchYaml({ rows: [
        fixtureRow(log160, 'tool-search-80'),
        freezeRow(join(homeDir, 'step4-160-freeze.jsonl')),
        ptcRow(join(homeDir, 'step4-160-ptc-probe.jsonl')),
        toolSearchRow(searchProbe160),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: {
            logFile: join(homeDir, 'step4-160-events.jsonl'),
            mockToolCount: 160,
            followupAfterTurn: 1,
            followupText: 'search next turn marker',
          },
        },
      ] })
      const run160 = runHeadless(homeDir, 'step4-160.yml', patch160, ['tool search 160 tools'], { cwd: fiveFileWorkspace })
      assert.equal(run160.status, 0, run160.stderr)
      assert.match(run160.stdout, /tool-search-next-turn-finished/)
      const calls160 = parseJsonLines(log160).filter(entry => entry.purpose === null)
      assert.equal(calls160.length, 5)
      assert.equal(JSON.stringify(calls160[0].tools), JSON.stringify(turn1Calls[0].tools),
        '80 and 160 mock tools must produce the same constant-size first-Turn folded tools payload')
      const transforms160 = parseJsonLines(searchProbe160).filter(row => row.event === 'view-transform')
      assert.ok(transforms160[0].toolCount >= 160, '160-tool view transform sees the larger catalog')

      // Cold unload: same session replayed with tool-search absent restores the Step 3 folded view.
      const offLog = join(homeDir, 'step4-off-llm.jsonl')
      const offPtcProbe = join(homeDir, 'step4-off-ptc-probe.jsonl')
      const offPatch = patchYaml({ rows: [
        fixtureRow(offLog, 'native-followup'),
        freezeRow(join(homeDir, 'step4-off-freeze.jsonl')),
        ptcRow(offPtcProbe),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: { logFile: join(homeDir, 'step4-off-events.jsonl'), mockToolCount: 80 },
        },
      ] })
      const offRun = runHeadless(homeDir, 'step4-off.yml', offPatch,
        ['--session-id', sessionId, 'followup without tool search'], { cwd: fiveFileWorkspace })
      assert.equal(offRun.status, 0, offRun.stderr)
      assert.match(offRun.stdout, /native-followup-finished/)
      const offCalls = parseJsonLines(offLog).filter(entry => entry.purpose === null)
      assert.equal(offCalls.length, 1)
      const offTools = offCalls[0].tools
      assert.equal(offTools.length, 1)
      assert.equal(offTools[0].name, 'run_code')
      assert.match(offTools[0].description, /fixture_tool_42/,
        'without tool-search the Step 3 folded view restores all visible tools')
      assert.doesNotMatch(offTools[0].description, /search_tools/,
        'unloaded tool-search must leave no search gateway in the view')
      const offPtcRows = parseJsonLines(offPtcProbe)
      const offSnapshots = offPtcRows.filter(row => row.event === 'view-snapshot' && row.sessionId === sessionId)
      assert.ok(offSnapshots.length >= 1)
      assert.equal(offSnapshots[0].seamApplied, false, 'ptc falls back to Step 3 direct view without a seam provider')
      assert.equal(offSnapshots[0].toolNames.includes('search_tools'), false)
      assert.ok(offSnapshots[0].toolNames.includes('fixture_tool_42'))
      assert.ok(offSnapshots[0].toolCount >= 80, 'all mock tools are restored in the Step 3 folded view')

      record('Step 4 tool search 80 tools',
        'first-turn folded desc=' + String(searchFirstDescriptionChars) + ' chars vs baseline ' + String(baselineDescriptionChars) +
        ' chars; 80/160 first-turn tools byte-identical; turn 1 steps byte-identical with hit not callable; ' +
        'turn 2 signatures include fixture_tool_42 and call succeeds; activation record ignorable; ' +
        'cold unload restored Step 3 view with ' + String(offSnapshots[0].toolCount) + ' folded tools and no search gateway')
    }

    // ---- Step 4b: in-process unload of tool-search restores Step 3 folded view ----
    {
      const log = join(homeDir, 'step4-toggle-llm.jsonl')
      const ptcProbe = join(homeDir, 'step4-toggle-ptc-probe.jsonl')
      const freezeProbe = join(homeDir, 'step4-toggle-freeze.jsonl')
      const searchProbe = join(homeDir, 'step4-toggle-search-probe.jsonl')
      const eventProbe = join(homeDir, 'step4-toggle-events.jsonl')
      const patch = patchYaml({ rows: [
        fixtureRow(log, 'tool-search-80'),
        freezeRow(freezeProbe),
        ptcRow(ptcProbe),
        {
          id: 'verify-probe',
          name: '@dsh-fixture/verify-probe',
          config: {
            logFile: eventProbe,
            mockToolCount: 80,
            followupAfterTurn: 1,
            followupText: 'search next turn marker',
            toolSearchProbe: searchProbe,
            unloadToolSearchAfterTurn: 1,
          },
        },
      ] })
      const run = runHeadless(homeDir, 'step4-toggle.yml', patch, ['tool search toggle'], { cwd: fiveFileWorkspace })
      assert.equal(run.status, 0, run.stderr)
      assert.match(run.stdout, /tool-search-next-turn-finished/)
      const mainCalls = parseJsonLines(log).filter(entry => entry.purpose === null)
      assert.equal(mainCalls.length, 5)
      const sessionId = mainCalls[0].sessionId
      const turn1Calls = mainCalls.slice(0, 3)
      const turn2Calls = mainCalls.slice(3, 5)
      const turn1ToolsBytes = turn1Calls.map(entry => JSON.stringify(entry.tools))
      assert.equal(turn1ToolsBytes[1], turn1ToolsBytes[0])
      assert.equal(turn1ToolsBytes[2], turn1ToolsBytes[0])
      for (const entry of turn1Calls) {
        assert.equal(entry.tools.length, 1)
        assert.equal(entry.tools[0].name, 'run_code')
        assert.match(entry.tools[0].description, /search_tools/)
        assert.doesNotMatch(entry.tools[0].description, /fixture_tool_42/)
      }
      assert.match(toolMessageText(turn1Calls[2].messages), /"availableInCurrentTurn":false/)
      for (const entry of turn2Calls) {
        assert.equal(entry.tools.length, 1)
        assert.equal(entry.tools[0].name, 'run_code')
        assert.match(entry.tools[0].description, /fixture_tool_42/)
        assert.doesNotMatch(entry.tools[0].description, /search_tools/,
          'in-process unload must remove the search gateway from the Step 3 folded view')
      }
      assert.match(toolMessageText(turn2Calls[1].messages), /"activated":true/)

      const probeRows = parseJsonLines(eventProbe)
      assert.ok(probeRows.some(row => row.kind === 'tool-search-mounted'))
      const unloadedRow = probeRows.find(row => row.kind === 'tool-search-unloaded')
      assert.ok(unloadedRow, 'fixture must dispose the tool-search child plugin after turn 1')
      assert.equal(unloadedRow.fiberUid, null)
      const searchRows = parseJsonLines(searchProbe)
      assert.ok(searchRows.some(row => row.event === 'activation-persisted'))
      const searchDispose = searchRows.find(row => row.event === 'dispose')
      assert.ok(searchDispose)
      assert.equal(searchDispose.remainingProviders, 0)
      assert.equal(searchDispose.remainingCatalogs, 0)
      assert.equal(searchDispose.remainingPending, 0)

      const ptcRows = parseJsonLines(ptcProbe)
      const viewSnapshots = ptcRows.filter(row => row.event === 'view-snapshot' && row.sessionId === sessionId)
      assert.ok(viewSnapshots.length >= 2)
      assert.equal(viewSnapshots[0].seamApplied, true)
      assert.deepEqual(viewSnapshots[0].toolNames, ['search_tools'])
      assert.equal(viewSnapshots.at(-1).seamApplied, false, 'ptc falls back to Step 3 view after seam unload')
      assert.equal(viewSnapshots.at(-1).toolNames.includes('search_tools'), false)
      assert.ok(viewSnapshots.at(-1).toolNames.includes('fixture_tool_42'))
      assert.ok(viewSnapshots.at(-1).toolCount >= 80)
      assert.ok(ptcRows.some(row => row.event === 'tool-view-seam-detached'), 'ptc consumer sub-fiber must detach on unload')
      assert.equal(ptcRows.find(row => row.event === 'dispose').poolAfter.disposed, true)
      const freezeRows = parseJsonLines(freezeProbe)
      const freezeSnapshots = freezeRows.filter(row => row.event === 'snapshot')
      assert.ok(freezeSnapshots.length >= 2)
      assert.equal(freezeRows.find(row => row.event === 'dispose').remainingSnapshots, 0)

      record('Step 4 in-process unload',
        'turn 1 view filtered with only search_tools and hit hidden until turn 2; after tool-search child dispose ptc detached seam and restored ' +
        String(viewSnapshots.at(-1).toolCount) + ' folded tools without search gateway')
    }

  } finally {
    if (!keep) rmSync(homeDir, { recursive: true, force: true })
    else console.log('kept DSH_HOME: ' + homeDir)
  }
}

main().catch((error) => {
  console.error('VERIFY FAILED: ' + (error?.stack ?? error))
  process.exitCode = 1
})
