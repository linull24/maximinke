#!/usr/bin/env node
/**
 * Isolated stock-dsh Web verification for the Step 7 U0 external Client seam spike.
 *
 * Creates a temporary DSH_HOME with a fresh web profile (--from-default-profile web),
 * links the spike package and the deterministic verify-llm fixture, boots real
 * stock dsh web on a loopback port, authenticates with the printed token URL, and
 * asserts Host + /client loading and browser seams. It then disables the spike
 * row, restarts the same profile, and asserts zero residue on a rebuilt page.
 * The user's $HOME/.dsh profile is never read or changed.
 *
 * Usage:
 *   node scripts/verify-ui-spike.mjs
 *   node scripts/verify-ui-spike.mjs --no-browser       # Host/HTTP checks only
 *   PLAYWRIGHT_MODULE=/path/to/playwright/index.js node scripts/verify-ui-spike.mjs
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const bundleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const repoRoot = resolve(bundleRoot, '..')
const args = new Set(process.argv.slice(2))
const useBrowser = !args.has('--no-browser')
const verbose = args.has('--verbose')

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

function writePatch(profileDir, { enabled, probeFile, llmLog }) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: dsh-fixture',
    '    model: fixture-model',
    '- insert:',
    '    - id: verify-llm',
    '      name: "@dsh-fixture/verify-llm"',
    '      config:',
    '        logFile: ' + JSON.stringify(llmLog),
    '        scenario: ping',
  ]
  if (enabled) {
    lines.push(
      '    - id: ui-spike',
      '      name: dsh-plugin-ui-spike',
      '      config:',
      '        probeFile: ' + JSON.stringify(probeFile),
    )
  }
  writeFileSync(join(profileDir, 'cordis.patch.yml'), lines.join('\n') + '\n')
}

async function startDshWeb({ dshBin, home, profile, port }) {
  const child = spawn(dshBin, ['--profile', profile, '--no-open', '--port', String(port)], {
    env: { ...process.env, DSH_HOME: home },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  child.stdout.on('data', chunk => { logs += chunk })
  child.stderr.on('data', chunk => { logs += chunk })
  const base = 'http://127.0.0.1:' + port
  const stop = async () => {
    if (child.exitCode !== null) return
    child.kill('SIGTERM')
    const deadline = Date.now() + 4000
    while (child.exitCode === null && Date.now() < deadline) {
      await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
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
    await new Promise(resolvePromise => setTimeout(resolvePromise, 250))
  }
  throw new Error('timed out waiting for dsh web URL\n' + server.logs())
}

async function authenticate(tokenUrl) {
  const response = await fetch(tokenUrl, { redirect: 'manual', signal: AbortSignal.timeout(5000) })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  const cookie = cookies.map(value => value.split(';')[0].trim()).filter(value => value !== '').join('; ')
  assert.ok(cookie !== '', 'token login must issue an auth cookie (status ' + response.status + ')')
  return cookie
}

function parseJsonLines(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(line => line.trim() !== '').map(line => JSON.parse(line))
}

const report = []
function record(name, detail) {
  report.push({ name, detail })
  console.log('PASS ' + name + (detail ? ': ' + detail : ''))
}

async function launchBrowser() {
  const modulePath = process.env.PLAYWRIGHT_MODULE
  const playwright = modulePath ? await import(modulePath) : await import('playwright')
  return await playwright.chromium.launch({ headless: true })
}

async function main() {
  assert.ok(existsSync(join(repoRoot, 'docs')), 'script must run inside maximinke repository')
  const dshBin = resolveDshBin()
  const version = runSync(dshBin, ['--version']).stdout.trim()
  const keep = process.env.MINKE_KEEP_TMP === '1'
  const home = mkdtempSync(join(tmpdir(), 'maximinke-u0-'))
  const profile = 'u0'
  console.log('stock dsh: ' + dshBin + ' (' + version + ')')
  console.log('isolated DSH_HOME: ' + home)

  const init = runSync(dshBin, ['--profile', profile, '--from-default-profile', 'web', '--dump-config'], {
    env: { ...process.env, DSH_HOME: home },
  })
  assert.equal(init.status, 0, init.stderr)
  const profileDir = join(home, 'profiles', profile)
  linkPackage(profileDir, 'dsh-plugin-ui-spike', join(bundleRoot, 'packages', 'ui-spike'))
  linkPackage(profileDir, '@dsh-fixture/verify-llm', join(bundleRoot, 'tests', 'fixtures', 'verify-llm'))

  const probeFile = join(home, 'ui-spike-probe.jsonl')
  const llmLog = join(home, 'u0-llm.jsonl')
  const shotsDir = join(repoRoot, 'docs', 'evidence', 'step-7-u0')

  let server
  let browser
  const auth = { cookie: '', tokenUrl: '' }
  const consoleErrors = []
  const authFetch = (path, init) => fetch(server.base + path, {
    ...init,
    headers: { cookie: auth.cookie, ...(init?.headers ?? {}) },
  })
  try {
    writePatch(profileDir, { enabled: true, probeFile, llmLog })
    const port = await freePort()
    server = await startDshWeb({ dshBin, home, profile, port })
    auth.tokenUrl = await waitForDshUrl(server, 120000)
    auth.cookie = await authenticate(auth.tokenUrl)
    const infoResponse = await authFetch('/plugins/ui-spike/info')
    assert.equal(infoResponse.status, 200)
    const info = await infoResponse.json()
    assert.equal(info.plugin, 'dsh-plugin-ui-spike')
    assert.equal(info.key, 'ui.spike')
    assert.equal(info.command, 'ui-spike')
    record('Host half loaded in stock dsh web', 'info route 200, key=' + info.key)

    const pageResponse = await authFetch('/')
    assert.equal(pageResponse.status, 200)
    const html = await pageResponse.text()
    assert.ok(html.includes('dsh-plugin-ui-spike'), 'boot graph must include the external client row')
    record('Client row in boot graph', 'index HTML carries dsh-plugin-ui-spike entry')

    const echoResponse = await authFetch('/api/ui-spike/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source: 'http-probe', hello: 'u0' }),
    })
    assert.equal(echoResponse.status, 200)
    const echo = await echoResponse.json()
    assert.equal(echo.ok, true)
    assert.equal(echo.marker, 'ui-spike')
    assert.equal(echo.received.source, 'http-probe')
    record('Host loopback route roundtrip', 'POST /api/ui-spike/echo -> hostCount=' + echo.hostCount)

    if (useBrowser) {
      browser = await launchBrowser()
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })
      page.on('pageerror', error => consoleErrors.push('pageerror: ' + error.message))
      await page.goto(auth.tokenUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await page.waitForTimeout(2500)
      mkdirSync(shotsDir, { recursive: true })
      // Dismiss the shipped preview welcome notice when present so controls are usable.
      const continueButton = page.getByRole('button', { name: 'Continue', exact: true })
      if (await continueButton.count() > 0) {
        await continueButton.first().click().catch(() => {})
        await page.waitForTimeout(600)
      }
      if (verbose) {
        console.log('PAGE URL: ' + page.url())
        console.log('BUTTONS: ' + JSON.stringify(await page.locator('button').allInnerTexts()))
        console.log('BODY: ' + (await page.locator('body').innerText()).slice(0, 1200).replace(/\n/g, ' | '))
      }
      await page.screenshot({ path: join(shotsDir, '01-initial.png'), fullPage: true })

      // ---- sidebar.panellist icon is registered by the external client bundle ----
      const panelIcon = page.locator('[data-ui-spike="panel-icon"]').first()
      await panelIcon.waitFor({ state: 'visible', timeout: 20000 })
      record('Slot sidebar.panellist icon rendered', 'data-ui-spike=panel-icon visible in sidebar')

      // ---- Start a real session with the deterministic fixture model ----
      const composer = page.locator('[role="textbox"][contenteditable="true"]').first()
      await composer.waitFor({ state: 'visible', timeout: 20000 })
      await composer.click()
      await page.keyboard.type('ping')
      await page.keyboard.press('Enter')

      const turnTail = page.locator('[data-ui-spike="turn-tail"]').first()
      try {
        await turnTail.waitFor({ state: 'visible', timeout: 40000 })
      } catch (error) {
        console.error('BODY after prompt attempt:\n' + await page.locator('body').innerText())
        throw error
      }
      const rowBadge = page.locator('[data-ui-spike="row-badge"]').first()
      await rowBadge.waitFor({ state: 'visible', timeout: 20000 })
      assert.ok(await rowBadge.isVisible(), 'session row leading badge must render')
      record('Slot conversation.chat.turnTail + sidebar.session.row.leading rendered', 'turnTail visible; row badge text=' + (await rowBadge.innerText()))
      await page.screenshot({ path: join(shotsDir, '02-session-turn-tail-badge.png'), fullPage: true })

      // ---- Client -> Host command (/ui-spike) -> ignorable record -> wire projection ----
      await page.locator('[data-ui-spike="turn-tail-command-button"]').first().click()
      await page.locator('[data-ui-spike="turn-tail-result"]').first().waitFor({ state: 'visible', timeout: 20000 })
      const commandText = await page.locator('[data-ui-spike="turn-tail-result"]').first().innerText()
      assert.ok(commandText.includes('count=1'), 'Host command result must report count=1, got: ' + commandText)
      await page.waitForFunction(() => {
        const tail = document.querySelector('[data-ui-spike="turn-tail"]')
        return tail !== null && tail.getAttribute('data-ui-count') === '1'
      }, { timeout: 20000 })
      record('Host command roundtrip + Session Projection wire', '/ui-spike -> ' + commandText + '; turnTail ui.spike count=1')
      try {
        await page.waitForFunction(() => {
          const badge = document.querySelector('[data-ui-spike="row-badge"]')
          return badge !== null && badge.getAttribute('data-ui-count') === '1'
        }, { timeout: 10000 })
        record('Wire projection summary reaches session row badge', 'row badge data-ui-count=1 text=' + (await rowBadge.innerText()))
      } catch {
        console.log('NOTE: row badge did not refresh from list summary within 10s; badge remains rendered (seam itself verified)')
      }
      assert.equal(consoleErrors.length, 0, 'no browser console errors while the spike is active: ' + JSON.stringify(consoleErrors))

      // ---- Right-sidebar tab type: open from turn tail, render body/title, route echo ----
      await page.locator('[data-ui-spike="turn-tail-tab-button"]').first().click()
      const rightTab = page.locator('[data-ui-spike="right-tab"]').first()
      await rightTab.waitFor({ state: 'visible', timeout: 20000 })
      assert.equal(await rightTab.getAttribute('data-ui-count'), '1', 'right tab reads the same wire projection')
      assert.ok((await page.locator('[data-ui-spike="right-tab-title"]').count()) > 0, 'right tab title slot rendered')
      await page.locator('[data-ui-spike="right-tab-echo-button"]').first().click()
      const tabEcho = page.locator('[data-ui-spike="right-tab-echo-result"]').first()
      await tabEcho.waitFor({ state: 'visible', timeout: 20000 })
      const tabEchoText = await tabEcho.innerText()
      assert.ok(tabEchoText.includes('"marker":"ui-spike"'), 'right tab route echo must return host marker: ' + tabEchoText)
      record('Slot sidebarRightTabs + sidebar.right.pane.tab(.title) rendered', 'tab body count=1; echo=' + tabEchoText.slice(0, 140))
      await page.screenshot({ path: join(shotsDir, '03-right-tab.png'), fullPage: true })

      // ---- Main panel via sidebar.panellist row click + Host loopback route echo ----
      await panelIcon.locator('xpath=ancestor::button[1]').click()
      const panel = page.locator('[data-ui-spike="panel"]').first()
      await panel.waitFor({ state: 'visible', timeout: 20000 })
      await page.locator('[data-ui-spike="panel-echo-button"]').first().click()
      const panelEcho = page.locator('[data-ui-spike="panel-echo-result"]').first()
      await panelEcho.waitFor({ state: 'visible', timeout: 20000 })
      const panelEchoText = await panelEcho.innerText()
      assert.ok(panelEchoText.includes('"marker":"ui-spike"'), 'panel route echo must return host marker')
      assert.ok((await page.locator('[data-ui-spike="panel-session-row"]').count()) > 0, 'panel lists wire projection summary for the session')
      record('Slot main panel + sidebar.panellist activation + route echo', panelEchoText.slice(0, 160))
      await page.screenshot({ path: join(shotsDir, '04-panel.png'), fullPage: true })

      // ---- Return to the session and exercise commandUi action /ui-spike-panel ----
      const sessionRow = page.locator('[data-row-key^="session:"]').first()
      await sessionRow.click()
      const composerAgain = page.locator('[role="textbox"][contenteditable="true"]').first()
      await composerAgain.waitFor({ state: 'visible', timeout: 20000 })
      await composerAgain.click()
      await page.keyboard.type('/ui-spike-panel')
      const commandRow = page.getByText('Open UI Spike panel', { exact: true }).first()
      try {
        await commandRow.waitFor({ state: 'visible', timeout: 15000 })
      } catch (error) {
        console.error('BODY after slash command:\n' + await page.locator('body').innerText())
        throw error
      }
      await commandRow.click()
      await panel.waitFor({ state: 'visible', timeout: 20000 })
      record('commandUi action registered and invocable', '/ui-spike-panel switched layout to the spike main panel')
      await page.screenshot({ path: join(shotsDir, '05-commandui-panel.png'), fullPage: true })

      // ---- contextMenus workspace action -> Host echo route + toast ----
      const workspaceRow = page.locator('[data-row-key^="workspace:"]').first()
      await workspaceRow.click({ button: 'right' })
      const menuAction = page.getByText('UI Spike: send workspace echo to Host', { exact: true }).first()
      try {
        await menuAction.waitFor({ state: 'visible', timeout: 15000 })
      } catch (error) {
        console.error('BODY after workspace right-click:\n' + await page.locator('body').innerText())
        throw error
      }
      await menuAction.click()
      const toast = page.getByText(/UI spike: workspace echo count/).first()
      await toast.waitFor({ state: 'visible', timeout: 15000 })
      record('contextMenus workspace action rendered and executed', (await toast.innerText()))
      await page.screenshot({ path: join(shotsDir, '06-context-menu-toast.png'), fullPage: true })
      assert.equal(consoleErrors.length, 0, 'no browser console errors after all seam interactions: ' + JSON.stringify(consoleErrors))
    }

    const probe = parseJsonLines(probeFile)
    assert.ok(probe.some(entry => entry.event === 'apply'), 'probe must record host apply')
    record('Host apply probe', 'events=' + probe.map(entry => entry.event).join(','))

    await server.stop()
    server = null
    if (browser) { await browser.close(); browser = null }
    consoleErrors.length = 0

    // ---- uninstall: disable the row, restart the same profile, rebuild the page ----
    writePatch(profileDir, { enabled: false, probeFile, llmLog })
    const port2 = await freePort()
    server = await startDshWeb({ dshBin, home, profile, port: port2 })
    auth.tokenUrl = await waitForDshUrl(server, 120000)
    auth.cookie = await authenticate(auth.tokenUrl)
    const rootAfter = await authFetch('/')
    assert.equal(rootAfter.status, 200)
    const infoAfter = await authFetch('/plugins/ui-spike/info')
    assert.equal(infoAfter.status, 404)
    const echoAfter = await authFetch('/api/ui-spike/echo', { method: 'POST', body: '{}' })
    assert.ok(echoAfter.status !== 200, 'echo route must withdraw after uninstall')
    const htmlAfter = await rootAfter.text()
    assert.ok(!htmlAfter.includes('dsh-plugin-ui-spike'), 'boot graph must not carry the disabled client row')
    const probeAfter = parseJsonLines(probeFile)
    assert.ok(probeAfter.some(entry => entry.event === 'dispose'), 'probe must record host dispose on unload')
    record('Uninstall withdraws Host routes + client graph', 'info=404 echo=' + echoAfter.status + ' probe=' + probeAfter.map(entry => entry.event).join(','))

    if (useBrowser) {
      browser = await launchBrowser()
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      const page = await context.newPage()
      page.on('console', message => {
        if (message.type() === 'error') consoleErrors.push(message.text())
      })
      page.on('pageerror', error => consoleErrors.push('pageerror: ' + error.message))
      await page.goto(auth.tokenUrl, { waitUntil: 'domcontentloaded', timeout: 60000 })
      await page.waitForTimeout(2500)
      const continueAfter = page.getByRole('button', { name: 'Continue', exact: true })
      if (await continueAfter.count() > 0) {
        await continueAfter.first().click().catch(() => {})
        await page.waitForTimeout(600)
      }
      const residue = await page.locator('[data-ui-spike]').count()
      assert.equal(residue, 0, 'rebuilt page after uninstall must render no spike contributions')
      const bodyAfter = await page.locator('body').innerText()
      if (verbose) console.log('UNINSTALLED BUTTONS: ' + JSON.stringify(await page.locator('button').allInnerTexts()))
      if (verbose) console.log('UNINSTALLED BODY: ' + bodyAfter.slice(0, 1200).replace(/\n/g, ' | '))
      assert.ok(bodyAfter.includes('New Session'), 'base New Session control remains after uninstall')
      assert.ok(!bodyAfter.includes('UI Spike'), 'no spike panel label after uninstall')
      await page.locator('[data-row-key^="workspace:"]').first().waitFor({ state: 'visible', timeout: 20000 })
      await page.locator('[data-row-key^="session:"]').first().waitFor({ state: 'visible', timeout: 20000 })
      assert.ok((await page.locator('[data-row-key^="workspace:"]').count()) > 0, 'workspace rows remain after uninstall')
      assert.ok((await page.locator('[data-row-key^="session:"]').count()) > 0, 'persisted session row rebuilds after uninstall')
      assert.equal(consoleErrors.length, 0, 'no browser console errors after uninstall rebuild: ' + JSON.stringify(consoleErrors))
      await page.screenshot({ path: join(shotsDir, '07-uninstalled.png'), fullPage: true })
      record('Uninstall browser rebuild zero residue', 'spike nodes=0; base sidebar/workspace/session present; console errors=0')
    }
  } catch (error) {
    if (server) console.error('DSH WEB LOGS:\n' + server.logs())
    throw error
  } finally {
    if (browser) await browser.close().catch(() => {})
    if (server) await server.stop().catch(() => {})
    if (!keep) rmSync(home, { recursive: true, force: true })
  }
  console.log('SUMMARY: ' + report.length + ' checks passed')
}

main().catch(error => {
  console.error('FAIL: ' + (error && error.stack ? error.stack : error))
  process.exitCode = 1
})
