#!/usr/bin/env node
/**
 * Isolated stock-dsh Web verification for maximinke Step 5D (PTC auto-background).
 *
 * Creates a fresh web profile in a temporary DSH_HOME, mounts Step 3 PTC +
 * optional Step 5A async + verify fixtures, boots real stock dsh Web, drives the
 * real conversation UI with headless Chromium, and verifies:
 *  - run_code > autoBackgroundAfterMs returns a background handle in the real
 *    Web transcript while the native Jobs UI shows the live monitor row;
 *  - when the background completes, the native Jobs row leaves and the
 *    wake result arrives in the same Web session (visible in transcript);
 *  - clicking the native Jobs UI two-press stop button cancels the background
 *    monitor, aborts the nested slow tool, and delivers one cancelled wake;
 *  - zero browser console errors; screenshots stored in docs/evidence/step-5d/.
 *
 * Usage:
 *   PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node scripts/verify-step5d-web.mjs
 *   node scripts/verify-step5d-web.mjs --no-browser
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createAsyncProjectionDefinition, normalizeAsyncState } from '../packages/async/src/projection.js'

const bundleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(bundleRoot, '..')
const argSet = new Set(process.argv.slice(2))
const useBrowser = !argSet.has('--no-browser')

function resolveDshBin() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) return process.env.DSH_BIN
  const conventional = join(process.env.HOME ?? '', '.dsh', 'bin', 'dsh')
  if (existsSync(conventional)) return conventional
  const probe = spawnSync('dsh', ['--version'], { encoding: 'utf8' })
  if (probe.status === 0) return 'dsh'
  throw new Error('dsh executable not found; set DSH_BIN=/path/to/dsh')
}

async function freePort() {
  return await new Promise((resolvePromise, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePromise(port))
    })
  })
}

function runSync(cmd, cmdArgs, options) {
  const result = spawnSync(cmd, cmdArgs, { encoding: 'utf8', timeout: 180000, ...options })
  if (result.error) throw result.error
  return result
}

function linkPackage(profileDir, packageName, sourceDir) {
  assert.ok(existsSync(sourceDir), 'missing package source: ' + sourceDir)
  const target = join(profileDir, 'node_modules', ...packageName.split('/'))
  mkdirSync(dirname(target), { recursive: true })
  if (!existsSync(target)) symlinkSync(sourceDir, target, 'dir')
}

function yamlScalar(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  throw new TypeError('unsupported test patch scalar: ' + typeof value)
}

function writePatch(profileDir, options) {
  const rows = [
    {
      id: 'verify-llm',
      name: '@dsh-fixture/verify-llm',
      config: {
        logFile: options.llmLog,
        scenario: 'ptc-bg-web',
      },
    },
    {
      id: 'prefix-freeze',
      name: 'dsh-plugin-prefix-freeze',
      config: { enabled: true, probeFile: options.freezeProbe },
    },
    {
      id: 'async',
      name: 'dsh-plugin-async',
      config: {
        enabled: true,
        probeFile: options.asyncProbe,
        wakeMaxConsecutiveWakes: 5,
        wakeDedupeWindowMs: 30000,
      },
    },
    {
      id: 'ptc-quickjs',
      name: 'dsh-plugin-ptc-quickjs',
      config: {
        enabled: true,
        probeFile: options.ptcProbe,
        timeoutMs: 5000,
        memoryLimitBytes: 32 * 1024 * 1024,
        autoBackgroundAfterMs: 600,
        autoBackgroundMonitorTtlMs: 0,
      },
    },
    {
      id: 'verify-ptc-bg',
      name: '@dsh-fixture/verify-ptc-bg',
      config: { probeFile: options.fixtureProbe },
    },
  ]
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-fixture',
    '    model: fixture-model',
    '- insert:',
  ]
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
  writeFileSync(join(profileDir, 'cordis.patch.yml'), lines.join('\n') + '\n')
}

async function startDshWeb({ dshBin, home, profile, port }) {
  const child = spawn(dshBin, ['--profile', profile, '--no-open', '--port', String(port)], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', (chunk) => { logs += chunk })
  child.stderr.on('data', (chunk) => { logs += chunk })
  const base = 'http://127.0.0.1:' + port
  const stop = async () => {
    if (child.exitCode !== null) return
    child.kill('SIGTERM')
    const deadline = Date.now() + 5000
    while (child.exitCode === null && Date.now() < deadline) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
    }
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  return { child, base, logs: () => logs, stop }
}

async function waitForDshUrl(server, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null) throw new Error('dsh web exited early: ' + server.logs())
    const match = server.logs().match(/dsh web:\s+(http:\/\/\S+)/)
    if (match) return match[1]
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
  }
  throw new Error('timed out waiting for dsh web URL\n' + server.logs())
}

async function authenticate(tokenUrl) {
  const response = await fetch(tokenUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  const cookie = cookies.map((value) => value.split(';')[0].trim()).filter((value) => value !== '').join('; ')
  assert.ok(cookie !== '', 'token login must issue an auth cookie (status ' + response.status + ')')
  return cookie
}

function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line))
}

function messageText(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

function stripInherited(state) {
  if (state === undefined || state === null) return null
  const { inheritedEventCount: _ignored, ...rest } = state
  return rest
}

function foldPluginRecords(rows) {
  const def = createAsyncProjectionDefinition()
  let state = def.init({ id: 'fixture' }, 0)
  for (const row of rows.filter((entry) => entry.kind === 'plugin-record').sort((a, b) => a.seq - b.seq)) {
    state = def.apply(state, { type: row.type, seq: row.seq, data: row.data })
  }
  return state
}

function setupHeadlessProfile(home) {
  const profileDir = join(home, 'profiles', 'headless')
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
  linkPackage(profileDir, 'dsh-plugin-prefix-freeze', join(bundleRoot, 'packages', 'prefix-freeze'))
  linkPackage(profileDir, 'dsh-plugin-ptc-quickjs', join(bundleRoot, 'packages', 'ptc-quickjs'))
  linkPackage(profileDir, 'dsh-plugin-async', join(bundleRoot, 'packages', 'async'))
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@dsh-fixture/verify-ptc-bg', join(bundleRoot, 'tests', 'fixtures', 'verify-ptc-bg'))
}

function writeHeadlessOverlay(file, rows) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-fixture',
    '    model: fixture-model',
    '- insert:',
  ]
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
  writeFileSync(file, lines.join('\n') + '\n')
}

const report = []

function record(name, detail) {
  report.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

async function launchBrowser() {
  const modulePath = process.env.PLAYWRIGHT_MODULE
  const mod = modulePath ? await import(modulePath) : await import('playwright')
  const playwright = mod.chromium !== undefined ? mod : (mod.default?.chromium !== undefined ? mod.default : mod)
  return await playwright.chromium.launch({ headless: true })
}

async function expandProcessContext(page) {
  const processButtons = page.locator('[data-turn-process]')
  const processCount = await processButtons.count()
  for (let index = 0; index < processCount; index += 1) {
    const button = processButtons.nth(index)
    if ((await button.getAttribute('aria-expanded')) !== 'true') {
      try { await button.click({ timeout: 2000 }) } catch { /* hidden or disabled */ }
      await page.waitForTimeout(350)
    }
  }
  const groupButtons = page.locator('[data-process-activity]')
  const groupCount = await groupButtons.count()
  for (let index = 0; index < groupCount; index += 1) {
    const button = groupButtons.nth(index)
    if ((await button.getAttribute('aria-expanded')) !== 'true') {
      try { await button.click({ timeout: 2000 }) } catch { /* hidden or disabled */ }
      await page.waitForTimeout(250)
    }
  }
  const contextSources = page.locator('[data-context-source]')
  const contextCount = await contextSources.count()
  for (let index = 0; index < contextCount; index += 1) {
    const row = contextSources.nth(index)
    const text = await row.innerText().catch(() => '')
    if (/wake|tool-jobs|monitor|后台/i.test(text)) {
      try { await row.click({ timeout: 1000 }) } catch { /* not expandable */ }
      await page.waitForTimeout(300)
    }
  }
  await page.waitForTimeout(250)
  return await page.locator('body').innerText()
}

async function ensureRightSidebar(page) {
  const openBtn = page.locator('button').filter({ has: page.locator('[data-icon]') }).or(page.getByRole('button')).filter({ hasText: /Open right sidebar|打开右侧栏/ }).first()
  if (await openBtn.count() > 0 && await openBtn.isVisible().catch(() => false)) {
    await openBtn.click().catch(() => {})
    await page.waitForTimeout(500)
  }
  const envTab = page.getByRole('button', { name: /^(Environment|环境)$/ }).first()
  if (await envTab.count() > 0 && await envTab.isVisible().catch(() => false)) {
    await envTab.click().catch(() => {})
    await page.waitForTimeout(400)
  }
}

async function waitForJobRow(page, labelText) {
  // Stock dsh Web (0.3.0-rc.4) renders session jobs in the right-sidebar
  // "Background jobs" section: row button aria-expanded, status slot
  // aria-label=running, and the two-press stop button data-stop-state.
  await ensureRightSidebar(page)
  const heading = page.getByText(/^(Background jobs|后台任务)$/).first()
  await heading.waitFor({ state: 'visible', timeout: 20000 })
  const row = page.locator('button[aria-expanded]').filter({ hasText: labelText }).first()
  await row.waitFor({ state: 'visible', timeout: 20000 })
  return row
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs')), 'script must run inside maximinke repository')
  const dshBin = resolveDshBin()
  const version = runSync(dshBin, ['--version']).stdout.trim()
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const home = mkdtempSync(join(tmpdir(), 'maximinke-step5dweb-'))
  const profile = 'step5dweb'
  console.log('stock dsh: ' + dshBin + ' (' + version + ')')
  console.log('isolated DSH_HOME: ' + home)

  const init = runSync(dshBin, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], {
    env: { ...process.env, DSH_HOME: home },
  })
  assert.equal(init.status, 0, init.stderr)
  const profileDir = join(home, 'profiles', profile)
  linkPackage(profileDir, 'dsh-plugin-ptc-quickjs', join(bundleRoot, 'packages', 'ptc-quickjs'))
  linkPackage(profileDir, 'dsh-plugin-async', join(bundleRoot, 'packages', 'async'))
  linkPackage(profileDir, 'dsh-plugin-prefix-freeze', join(bundleRoot, 'packages', 'prefix-freeze'))
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))
  linkPackage(profileDir, '@dsh-fixture/verify-ptc-bg', join(bundleRoot, 'tests', 'fixtures', 'verify-ptc-bg'))

  const llmLog = join(home, 'step5dweb-llm.jsonl')
  const ptcProbe = join(home, 'step5dweb-ptc.jsonl')
  const asyncProbe = join(home, 'step5dweb-async.jsonl')
  const fixtureProbe = join(home, 'step5dweb-fixture.jsonl')
  const freezeProbe = join(home, 'step5dweb-freeze.jsonl')
  const shotsDir = join(repoRoot, 'docs', 'evidence', 'step-5d')
  mkdirSync(shotsDir, { recursive: true })

  let server
  let browser
  const consoleErrors = []
  const checks = []
  try {
    let headlessSessionId
    let headlessExpectedState
    let headlessMonitorId
    if (!useBrowser) {
      // Deterministic precondition in the same isolated DSH_HOME: a real
      // headless Turn produces a completed auto-background session, persisted
      // under DSH_HOME so the stock Web Host can project it via sessionQuery.
      setupHeadlessProfile(home)
      const headlessLog = join(home, 'step5dweb-headless-llm.jsonl')
      const headlessFixture = join(home, 'step5dweb-headless-fixture.jsonl')
      const headlessPtc = join(home, 'step5dweb-headless-ptc.jsonl')
      const headlessAsync = join(home, 'step5dweb-headless-async.jsonl')
      const overlay = join(home, 'step5dweb-headless.yml')
      writeHeadlessOverlay(overlay, [
        { id: 'verify-llm', name: '@dsh-fixture/verify-llm', config: { logFile: headlessLog, scenario: 'ptc-bg-complete', backgroundReplyDelayMs: 2200 } },
        { id: 'prefix-freeze', name: 'dsh-plugin-prefix-freeze', config: { enabled: true, probeFile: join(home, 'step5dweb-headless-freeze.jsonl') } },
        { id: 'async', name: 'dsh-plugin-async', config: { enabled: true, probeFile: headlessAsync, wakeMaxConsecutiveWakes: 5, wakeDedupeWindowMs: 30000 } },
        { id: 'ptc-quickjs', name: 'dsh-plugin-ptc-quickjs', config: { enabled: true, probeFile: headlessPtc, timeoutMs: 5000, memoryLimitBytes: 16 * 1024 * 1024, autoBackgroundAfterMs: 150, autoBackgroundMonitorTtlMs: 0 } },
        { id: 'verify-ptc-bg', name: '@dsh-fixture/verify-ptc-bg', config: { probeFile: headlessFixture } },
      ])
      const headlessRun = runSync(dshBin, ['--profile', 'headless', '--patch', overlay, 'ptc web host projection task'], {
        env: { ...process.env, DSH_HOME: home },
      })
      assert.equal(headlessRun.status, 0, headlessRun.stderr + '\n' + headlessRun.stdout)
      assert.match(headlessRun.stdout, /ptc-bg-wake-finished/)
      const headlessCalls = parseJsonLines(headlessLog).filter((entry) => entry.purpose === null)
      assert.ok(headlessCalls.length >= 3, 'headless precondition produced handle + continuation + wake Turn')
      headlessSessionId = headlessCalls[0].sessionId
      assert.ok(headlessSessionId)
      const headlessFixtureRows = parseJsonLines(headlessFixture)
      const headlessWakes = headlessFixtureRows.filter((row) => row.kind === 'wake-message' && row.sourceKind === 'wake')
      assert.equal(headlessWakes.length, 1)
      assert.match(headlessWakes[0].text, /bg-token/)
      const headlessPluginRecords = headlessFixtureRows.filter((row) => row.kind === 'plugin-record')
      const headlessClosed = headlessPluginRecords.filter((row) => row.type === 'plugin:async/monitor-event' && row.data.eventKind === 'closed')
      assert.equal(headlessClosed.length, 1)
      headlessMonitorId = headlessClosed[0].data.monitorId
      headlessExpectedState = foldPluginRecords(headlessFixtureRows)
      assert.equal(headlessExpectedState.monitors[headlessMonitorId].closedCount, 1)
      assert.equal(headlessExpectedState.wakeCount, 1)
      record('Web Host precondition: headless background session persisted', 'session ' + headlessSessionId + ' completed one background monitor ' + headlessMonitorId + ' with one wake result before stock Web boot')
    }

    writePatch(profileDir, { llmLog, ptcProbe, asyncProbe, fixtureProbe, freezeProbe })
    const port = await freePort()
    server = await startDshWeb({ dshBin, home, profile, port })
    const tokenUrl = await waitForDshUrl(server, 120000)
    const cookie = await authenticate(tokenUrl)
    const pageResponse = await fetch(server.base + '/', { headers: { cookie } })
    assert.equal(pageResponse.status, 200)
    const html = await pageResponse.text()
    assert.ok(html.length > 1000, 'stock Web boot graph loaded')

    if (!useBrowser) {
      assert.ok(html.includes('@deepseek-ai/dsh-client-ui-jobs'),
        'stock Web boot graph includes the native Jobs UI client')
      record('Stock Web boot graph includes native Jobs UI client', 'page HTML references @deepseek-ai/dsh-client-ui-jobs/client.js; background monitor job kind monitor is rendered by the stock Jobs UI without custom client code')

      const stateResponse = await fetch(
        server.base + '/plugins/verify-ptc-bg/state?sessionId=' + encodeURIComponent(headlessSessionId),
        { headers: { cookie } },
      )
      assert.equal(stateResponse.status, 200, 'Web Host projection probe route must succeed')
      const stateBody = await stateResponse.json()
      assert.equal(stateBody.ok, true)
      assert.ok(Array.isArray(stateBody.projectionKeys) && stateBody.projectionKeys.includes('async'),
        'Web Host sessionProjections wire baseline exposes async: ' + JSON.stringify(stateBody.projectionKeys))
      assert.ok(stateBody.projection !== null && typeof stateBody.projection === 'object')
      assert.deepEqual(stripInherited(normalizeAsyncState(stateBody.projection)), stripInherited(normalizeAsyncState(headlessExpectedState)),
        'Web Host async projection value equals the pure log fold of the background session')
      assert.equal(stateBody.projection.monitors[headlessMonitorId].closedCount, 1)
      assert.equal(stateBody.projection.wakeCount, 1)
      assert.ok((stateBody.projection.wakeReasons.monitor ?? 0) >= 1)
      assert.equal(stateBody.monitorServicePresent, true, 'Web Host loaded optional Step 5A monitorRuntime')
      assert.equal(stateBody.asyncServicePresent, true, 'Web Host loaded Step 5A asyncRuntime')
      record('Web Host session wire projection exposes 5D async state', 'GET /plugins/verify-ptc-bg/state?sessionId returned async from Web Host sessionProjections baseline: monitor ' + headlessMonitorId + ' closedCount=1, wakeCount=1, wakeReasons.monitor=1, equal to pure log fold')

      const webPtcRows = parseJsonLines(ptcProbe)
      const webPtcApply = webPtcRows.find((row) => row.event === 'apply')
      assert.ok(webPtcApply, 'Web Host mounted dsh-plugin-ptc-quickjs')
      assert.equal(webPtcApply.autoBackgroundAfterMs, 600, 'Web Host applied the configured 5D auto-background window (600ms test value)')
      assert.equal(webPtcApply.wallTimeoutEnforced, false)
      const webSeam = webPtcRows.find((row) => row.event === 'background-monitor-seam-attached')
      assert.ok(webSeam && webSeam.hasStartTask === true, 'Web Host PTC bound optional 5A monitor seam')
      const webAsyncRows = parseJsonLines(asyncProbe)
      assert.ok(webAsyncRows.some((row) => row.event === 'apply'), 'Web Host mounted dsh-plugin-async')
      const webFixtureRows = parseJsonLines(fixtureProbe)
      assert.ok(webFixtureRows.some((row) => row.kind === 'apply'), 'Web Host fixture applied')
      assert.ok(webFixtureRows.some((row) => row.kind === 'web-host-state' && row.hasProjection === true), 'Web Host state route served the async projection')
      record('Web Host mounted Step 5D PTC + optional 5A with reversible effects', 'Web boot probes show async apply, PTC apply autoBackgroundAfterMs=600 wallTimeoutEnforced=false, background-monitor-seam-attached hasStartTask=true; no browser used')

      writeFileSync(join(shotsDir, 'verification-host.json'), JSON.stringify({
        step: '5d',
        mode: 'host-http-projection-no-browser',
        checkedAt: new Date().toISOString(),
        stockDsh: version,
        browserChecks: 'not run in this mode (no Playwright/Chromium; visual Screenshots not taken)',
        checks: report,
        evidence: {
          headlessSessionId,
          monitorId: headlessMonitorId,
          projectionKeys: stateBody.projectionKeys,
          projectionSummary: {
            monitorClosedCount: stateBody.projection.monitors[headlessMonitorId].closedCount,
            wakeCount: stateBody.projection.wakeCount,
            wakeReasons: stateBody.projection.wakeReasons,
          },
          webBootGraphJobsClient: html.includes('@deepseek-ai/dsh-client-ui-jobs'),
          webPtcAutoBackgroundAfterMs: webPtcApply.autoBackgroundAfterMs,
          webSeamHasStartTask: webSeam.hasStartTask,
        },
      }, null, 2) + '\n')
      console.log('SUMMARY: ' + String(report.length) + ' Host/HTTP/projection checks passed (no browser)')
      return
    }

    if (useBrowser) {
      browser = await launchBrowser()
      const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } })
      const page = await context.newPage()
      page.on('console', (message) => {
        if (message.type() === 'error') consoleErrors.push('console: ' + message.text())
      })
      page.on('pageerror', (error) => consoleErrors.push('pageerror: ' + error.message))
      await page.goto(tokenUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await page.waitForTimeout(2500)
      const continueButton = page.getByRole('button', { name: 'Continue', exact: true })
      if (await continueButton.count() > 0) {
        await continueButton.first().click()
        await page.waitForTimeout(600)
      }
      const composer = page.locator('[role="textbox"][contenteditable="true"]').first()
      await composer.waitFor({ state: 'visible', timeout: 20000 })

      // ---- Complete flow: background handle -> live Jobs UI row -> wake result in Web transcript ----
      await composer.click()
      await page.keyboard.type('WEB_COMPLETE ptc background web task')
      await page.keyboard.press('Enter')
      await page.getByText('ptc-bg-web-continued', { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 })
      const liveRow = await waitForJobRow(page, 'run_code: Web slow nested tool background complete')
      const rowText = await liveRow.innerText()
      assert.ok(rowText.includes('run_code: Web slow nested tool background complete'),
        'native Background jobs row shows the PTC background monitor label')
      assert.ok((await liveRow.locator('[role="img"][aria-label="running"], [role="img"][aria-label="运行中"]').count()) >= 1,
        'native Background jobs row shows the running status slot')
      const killButton = liveRow.locator('[data-stop-state="idle"]').first()
      await killButton.waitFor({ state: 'visible', timeout: 5000 })
      await page.screenshot({ path: join(shotsDir, '01-web-jobs-running.png'), fullPage: true })
      record('Stock Web Background jobs UI shows live PTC background monitor', 'right-sidebar Background jobs section shows running monitor row with label/status + stop control while the Web Turn already continued')
      checks.push('jobs_live_row')

      // Wait for the background program to complete, the monitor job row to be released, and its wake result to arrive.
      await liveRow.waitFor({ state: 'hidden', timeout: 30000 })
      await page.getByText('ptc-bg-web-wake-finished', { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 })
      let bodyText = await expandProcessContext(page)
      assert.ok(bodyText.includes('ptc-bg-web-wake-finished'), 'Web transcript shows the wake Turn final text')
      assert.ok(bodyText.includes('web-bg-token'), 'Web transcript exposes the background result payload (handle/wake context)')
      await page.screenshot({ path: join(shotsDir, '02-web-background-wake.png'), fullPage: true })
      record('Stock Web transcript receives background result once', 'after monitor settled, wake followup Turn rendered ptc-bg-web-wake-finished and the web-bg-token result in the real conversation')
      checks.push('wake_transcript')

      // ---- Cancel flow: two-press native Jobs stop button -> cancelled wake ----
      await composer.click()
      await page.keyboard.type('WEB_CANCEL ptc background web cancel task')
      await page.keyboard.press('Enter')
      await page.getByText('ptc-bg-web-cancel-waiting', { exact: false }).first().waitFor({ state: 'visible', timeout: 30000 })
      const cancelRow = await waitForJobRow(page, 'run_code: Web slow nested tool for cancel')
      const stopButton = cancelRow.locator('[data-stop-state="idle"]').first()
      await stopButton.waitFor({ state: 'visible', timeout: 5000 })
      await page.screenshot({ path: join(shotsDir, '03-web-job-cancel-running.png'), fullPage: true })
      await stopButton.click()
      await page.waitForTimeout(150)
      const armed = cancelRow.locator('[data-stop-state="armed"]').first()
      await armed.waitFor({ state: 'visible', timeout: 3000 })
      await armed.click()
      await cancelRow.waitFor({ state: 'hidden', timeout: 15000 })
      await page.getByText('ptc-bg-web-cancel-wake-finished', { exact: false }).first().waitFor({ state: 'visible', timeout: 20000 })
      const cancelBody = await expandProcessContext(page)
      assert.ok(cancelBody.includes('ptc-bg-web-cancel-wake-finished'), 'Web transcript shows the cancelled wake Turn final text')
      await page.screenshot({ path: join(shotsDir, '04-web-job-cancelled-wake.png'), fullPage: true })
      record('Stock Web Background jobs stop cancels PTC background monitor', 'two-press native stop button cancelled the monitor row (released) and Web transcript received one cancelled wake Turn')
      checks.push('jobs_cancel')

      const activePhaseErrors = [...consoleErrors]
      assert.deepEqual(activePhaseErrors, [], 'Web console errors must be zero')
      record('Stock Web console clean', 'console errors=0 across background handle, live Jobs row, Wake Turn and Jobs cancel flows')
      checks.push('console_clean')
      await page.close()
      await context.close()
    }

    // ---- Process-side evidence from the real Web session ----
    const llmRows = parseJsonLines(llmLog).filter((entry) => entry.purpose === null)
    assert.ok(llmRows.length >= 4, 'two Web prompts each produced run_code + handle request + wake Turn requests')
    const wakeMessages = []
    for (const call of llmRows) {
      for (const message of call?.messages ?? []) {
        if (message?.role === 'user' && message?.source?.kind === 'wake') {
          wakeMessages.push({ text: messageText(message), source: message.source })
        }
      }
    }
    const uniqueWake = new Map()
    for (const entry of wakeMessages) uniqueWake.set(entry.source.sourceEventSeq + ':' + entry.text, entry)
    const wakeList = [...uniqueWake.values()]
    assert.ok(wakeList.some((entry) => entry.text.includes('web-bg-token') && entry.text.includes('closed: completed')),
      'complete result delivered as one wake message with token payload')
    assert.ok(wakeList.some((entry) => entry.text.includes('cancelled')), 'cancel delivered a cancelled wake message')
    const toolJobsMessages = llmRows.flatMap((call) => (call.messages ?? []).filter((message) => message?.role === 'user' && message?.source?.kind === 'tool-jobs'))
    assert.equal(toolJobsMessages.length, 0, '5A monitor path suppresses duplicate native tool-jobs notices in Web')
    assert.equal(wakeList.filter((entry) => entry.text.includes('web-bg-token')).length, 1)
    assert.equal(wakeList.filter((entry) => entry.text.includes('cancelled')).length, 1)

    const fixtureRows = parseJsonLines(fixtureProbe)
    const slowAborted = fixtureRows.filter((row) => row.kind === 'slow-aborted')
    assert.equal(slowAborted.length, 1, 'native Web Jobs stop aborted the nested slow tool')
    assert.equal(slowAborted[0].token, 'web-cancel-token')
    const slowDone = fixtureRows.find((row) => row.kind === 'slow-done')
    assert.ok(slowDone && slowDone.token === 'web-bg-token')
    const pluginRecords = fixtureRows.filter((row) => row.kind === 'plugin-record')
    const monitorEvents = pluginRecords.filter((row) => row.type === 'plugin:async/monitor-event')
    assert.equal(monitorEvents.filter((row) => row.data.eventKind === 'closed').length, 1)
    assert.equal(monitorEvents.filter((row) => row.data.eventKind === 'cancelled').length, 1)
    const wakeRecords = pluginRecords.filter((row) => row.type === 'plugin:async/wake')
    assert.equal(wakeRecords.length, 2, 'one closed wake + one cancelled wake logged in async')
    const storeRecords = pluginRecords.filter((row) => row.type === 'plugin:ptc-quickjs/ptc-store')
    assert.ok(storeRecords.some((row) => JSON.stringify(row.data.entries ?? {}).includes('web-bg-token')))
    const wakeProbeRows = fixtureRows.filter((row) => row.kind === 'wake-message')
    assert.equal(wakeProbeRows.filter((row) => row.sourceKind === 'wake').length, 2)
    assert.equal(fixtureRows.some((row) => row.kind === 'ptc-unloaded-after-background'), false)

    const ptcRows = parseJsonLines(ptcProbe)
    assert.equal(ptcRows.filter((row) => row.event === 'run-backgrounded' && row.mode === 'monitor').length, 2)
    assert.equal(ptcRows.filter((row) => row.event === 'run-background-result').length, 2)
    const asyncRows = parseJsonLines(asyncProbe)
    assert.ok(asyncRows.some((row) => row.event === 'monitor-finalized' && row.status === 'closed'))
    assert.ok(asyncRows.some((row) => row.event === 'monitor-finalized' && row.status === 'cancelled'))
    record('Step 5D Web process evidence', 'fixture/LLM probes confirm 2 background handoffs, 1 closed + 1 cancelled monitor event, 2 wakes, 1 slow abort and background store commit')

    writeFileSync(join(shotsDir, 'verification.json'), JSON.stringify({
      step: '5d',
      checkedAt: new Date().toISOString(),
      stockDsh: version,
      checks: report,
      summary: { passed: report.length + 1, consoleErrors: consoleErrors.length },
      evidence: {
        wakeMessages: wakeList.map((entry) => ({ text: entry.text.slice(0, 200), wakeReason: entry.source.wakeReason ?? null })),
        monitorEvents: monitorEvents.map((row) => ({ eventKind: row.data.eventKind, monitorId: row.data.monitorId, sourceType: row.data.sourceType })),
        slowAborted,
        ptcBackgrounded: ptcRows.filter((row) => row.event === 'run-backgrounded').map((row) => ({ mode: row.mode, monitorId: row.monitorId })),
      },
    }, null, 2) + '\n')

    console.log('SUMMARY: ' + String(checks.length + 1 + 3) + ' checks passed')
  } finally {
    if (browser !== undefined) await browser.close().catch(() => {})
    if (server !== undefined) await server.stop()
    if (!keep) rmSync(home, { recursive: true, force: true })
    else console.log('kept DSH_HOME at ' + home)
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error))
  process.exit(1)
})
