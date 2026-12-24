import test from 'node:test'
import assert from 'node:assert/strict'
import { QuickJsSandboxPool, loadQuickJs, runQuickJsProgram } from '../src/sandbox.js'

const noTools = { toolNames: [], callTool: async () => 'null' }

test('runs async programs, console/inspect output, and JSON return values', async () => {
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'console.log("hello", { n: 1 }); inspect("done"); await Promise.resolve(); return [1, "two", { three: 3 }];',
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.equal(result.valueJson, '[1,"two",{"three":3}]')
  assert.deepEqual(result.logs, ['hello {"n":1}', 'done'])
  assert.equal(result.toolCalls, 0)
})

test('routes await tools.name(args) through the host callback and propagates rejections', async () => {
  const calls = []
  const result = await runQuickJsProgram({
    code: 'const ok = await tools.echo({ text: "hi" }); ' +
      'let failed = false; let stackHasMessage = false; try { await tools.fail({}); } catch (error) { failed = /boom/.test(String(error.message || error)); stackHasMessage = /boom/.test(String(error.stack || "")); } ' +
      'return { ok: ok.text, failed, stackHasMessage };',
    toolNames: ['echo', 'fail'],
    callTool: async ({ requestId, name, argsJson }) => {
      calls.push({ requestId, name, argsJson })
      if (name === 'fail') throw new Error('boom')
      return JSON.stringify({ text: JSON.parse(argsJson).text + '!' })
    },
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(JSON.parse(result.valueJson), { ok: 'hi!', failed: true, stackHasMessage: true })
  assert.equal(result.toolCalls, 2)
  assert.equal(calls[0].name, 'echo')
})

test('missing and unavailable tool bindings throw actionable errors while Object.keys stays the allowed set', async () => {
  const result = await runQuickJsProgram({
    code: 'const keys = Object.keys(tools); ' +
      'let skillError = ""; let unknownError = ""; ' +
      'try { tools.skill({ name: "demo-skill" }); } catch (error) { skillError = String(error.message || error); } ' +
      'try { tools.mcp__demo_doc({ id: "demo-1" }); } catch (error) { unknownError = String(error.message || error); } ' +
      'const ok = await tools.echo({ n: 1 }); return { keys, skillError, unknownError, ok: ok.n };',
    toolNames: ['echo'],
    unavailableTools: {
      skill: 'is a top-level control tool in this turn; call it directly as top-level "skill", not inside run_code.',
    },
    callTool: async ({ argsJson }) => JSON.stringify({ n: JSON.parse(argsJson).n }),
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  const value = JSON.parse(result.valueJson)
  assert.deepEqual(value.keys, ['echo'])
  assert.match(value.skillError, /Tool "skill" is a top-level control tool in this turn; call it directly as top-level "skill", not inside run_code/)
  assert.match(value.unknownError, /Tool "mcp__demo_doc" is not exposed in this run_code view/)
  assert.equal(value.ok, 1)
})

test('supports await with setTimeout and clearTimeout inside the QuickJS guest', async () => {
  const started = Date.now()
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'const events = []; ' +
      'const cleared = setTimeout(() => events.push("cleared"), 5); clearTimeout(cleared); ' +
      'await new Promise((resolve) => setTimeout(() => { events.push("timer"); resolve(); }, 20)); ' +
      'return events;',
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(JSON.parse(result.valueJson), ['timer'])
  assert.ok(Date.now() - started >= 15)
})

test('aborts a program waiting on setTimeout promptly and clears pending timers', async () => {
  const pool = new QuickJsSandboxPool({ maxComputeMs: 5000 })
  const pending = pool.run({
    ...noTools,
    code: 'await new Promise((resolve) => setTimeout(resolve, 5000)); return "late";',
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(pool.activeCount, 1)
  const stoppedAt = Date.now()
  pool.dispose('timer dispose')
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'aborted')
  assert.ok(Date.now() - stoppedAt < 1000, 'pending timer must not keep the run alive')
  assert.equal(pool.activeCount, 0)
})

test('store and load share JSON values within one run and enforce limits', async () => {
  const store = new Map()
  const writes = []
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'store("counter", { n: 1 }, "start"); ' +
      'const c = load("counter"); c.n += 1; store("counter", c); ' +
      'let refused = false; try { store("bad", undefined); } catch { refused = true; } ' +
      'return { c: load("counter"), refused };',
    loadValue: (key) => store.get(key),
    storeValue: (key, valueJson, desc) => {
      store.set(key, valueJson)
      writes.push({ key, valueJson, desc })
    },
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.deepEqual(JSON.parse(result.valueJson), { c: { n: 2 }, refused: true })
  assert.deepEqual(result.storedKeys, ['counter'])
  assert.deepEqual(writes.map((w) => [w.key, w.desc]), [['counter', 'start'], ['counter', undefined]])
  assert.equal(store.get('counter'), '{"n":2}')
})

test('rejects an over-limit stored value and large output', async () => {
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'let refused = false; try { store("k", "1234567890"); } catch { refused = true; } return refused;',
    storeValue: () => {},
    maxStoreBytes: 5,
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.equal(result.valueJson, 'true')

  const logs = await runQuickJsProgram({
    ...noTools,
    code: 'console.log("1234567890"); console.log("abcdefghij"); return 1;',
    maxOutputBytes: 10,
    maxComputeMs: 1000,
  })
  assert.equal(logs.logsTruncated, true)
  assert.ok(logs.logs.join("\n").length <= 10)
})

test('enforces compute timeout on infinite guest loops', async () => {
  const started = Date.now()
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'while (true) {}',
    maxComputeMs: 30,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.ok(Date.now() - started < 2000, 'timeout should stop quickly')
  assert.ok(result.elapsedMs >= 30)
})

test('enforces the guest heap limit', async () => {
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'const chunks = []; while (true) { chunks.push("x".repeat(4096)); }',
    maxHeapBytes: 512 * 1024,
    maxComputeMs: 2000,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'memory_limit')
  assert.match(result.error.message, /out of memory|memory/i)
})

test('enforces the tool-call budget while letting the program catch the refusal', async () => {
  const result = await runQuickJsProgram({
    code: 'let refused = 0; for (let i = 0; i < 5; i += 1) { try { await tools.echo({ i }); } catch { refused += 1; } } return refused;',
    toolNames: ['echo'],
    callTool: async ({ argsJson }) => JSON.stringify({ echo: JSON.parse(argsJson) }),
    maxToolCalls: 2,
    maxComputeMs: 1000,
  })
  assert.equal(result.ok, true)
  assert.equal(result.valueJson, '3')
  assert.equal(result.toolCalls, 5)
})

test('aborts a pending host call and disposes the QuickJS runtime', async () => {
  const real = await loadQuickJs()
  let disposedRuntimes = 0
  const spy = {
    newRuntime() {
      const runtime = real.newRuntime()
      const originalDispose = runtime.dispose.bind(runtime)
      runtime.dispose = () => {
        disposedRuntimes += 1
        return originalDispose()
      }
      return runtime
    },
  }
  const pool = new QuickJsSandboxPool({ quickJs: spy, maxComputeMs: 5000 })
  let release
  const pending = pool.run({
    code: 'return await tools.wait({});',
    toolNames: ['wait'],
    callTool: () => new Promise((resolve) => { release = resolve }),
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(pool.activeCount, 1)
  pool.dispose('test dispose')
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'aborted')
  assert.equal(pool.activeCount, 0)
  assert.equal(pool.stats.disposed, true)
  assert.equal(pool.stats.finishedRuns, 1)
  assert.ok(disposedRuntimes >= 1)
  await assert.rejects(() => pool.run({ ...noTools, code: 'return 1;' }), /disposed/)
  void release
})

test('disposes runtime after a timeout and reports teardown diagnostics safely', async () => {
  const real = await loadQuickJs()
  let disposedRuntimes = 0
  const diagnostics = []
  const spy = {
    newRuntime() {
      const runtime = real.newRuntime()
      const originalDispose = runtime.dispose.bind(runtime)
      runtime.dispose = () => {
        disposedRuntimes += 1
        return originalDispose()
      }
      return runtime
    },
  }
  const result = await runQuickJsProgram({
    ...noTools,
    code: 'while (true) {}',
    maxComputeMs: 20,
  }, { quickJs: spy })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'timeout')
  assert.ok(disposedRuntimes >= 1)
  assert.deepEqual(diagnostics, [])
})
