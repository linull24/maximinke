/**
 * dsh-plugin-ui-spike - Step 7 U0 spike Host half.
 *
 * A minimal, strictly reversible external Cordis plugin that proves the
 * out-of-tree Host + /client seam in stock dsh Web without touching dsh core:
 *
 * - registers a client-visible Session projection `ui.spike` with a wire
 *   view carrying stub state;
 * - registers the human Host command `/ui-spike`, which appends an ignorable
 *   `plugin:ui/spike-state` record so the wire projection round-trips to
 *   the browser;
 * - registers loopback routes on the profile webserver:
 *     GET  /plugins/ui-spike/info   host presence probe
 *     POST /api/ui-spike/echo       client -> host action echo
 *
 * No model tools, no tool-view changes, no system-prompt changes, no core
 * source edits. Disabling the Loader row disposes every effect and withdraws
 * the projection, command, and routes.
 */

import { appendFileSync } from 'node:fs'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import z from '@deepseek-ai/schemastery'

/** Stable Cordis plugin name; the Loader row references this name. */
export const name = 'dsh-plugin-ui-spike'

/** Projection registry is mandatory: the plugin exists to serve wire state. */
export const inject = ['sessionProjections']

/** Client-visible wire projection key (ui namespace). */
export const SPIKE_KEY = 'ui.spike'

/** Durable ignorable plugin-record carrier for the stub state. */
export const SPIKE_RECORD = 'plugin:ui/spike-state'

/** Logical event name documented alongside the durable carrier. */
export const SPIKE_LOGICAL_EVENT = 'ui/spike-state'

/** Public loopback paths owned by this spike. */
export const INFO_PATH = '/plugins/ui-spike/info'
export const ECHO_PATH = '/api/ui-spike/echo'

export const Config = z.object({
  /** Verification-only JSONL probe file; empty performs no file I/O. */
  probeFile: z.string().default(''),
})

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ plugin: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Diagnostics must never break the spike or the host.
  }
}

function normalizeConfig(config = {}) {
  return { probeFile: typeof config?.probeFile === 'string' ? config.probeFile : '' }
}

function normalizeSpikeState(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('ui.spike state must be an object')
  }
  const count = typeof value.count === 'number' && Number.isSafeInteger(value.count) && value.count >= 0 ? value.count : 0
  const lastAction = typeof value.lastAction === 'string' ? value.lastAction : null
  const updatedAt = typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : null
  return { count, lastAction, updatedAt }
}

/** Minimal Zod-compatible schema used by the projection registry. */
const spikeStateSchema = { parse: normalizeSpikeState }

/**
 * Create the pure projection definition registered as `ui.spike`.
 * @returns {object} ProjectionDefinition with a client-visible wire view.
 */
export function createSpikeProjectionDefinition() {
  return {
    key: SPIKE_KEY,
    stateVersion: 1,
    stateSchema: spikeStateSchema,
    init() {
      return { count: 0, lastAction: null, updatedAt: null }
    },
    apply(state, event) {
      if (event.type !== SPIKE_RECORD && event.type !== SPIKE_LOGICAL_EVENT) return state
      return normalizeSpikeState(event.data)
    },
    wire: {
      viewSchema: spikeStateSchema,
      view: state => state,
    },
  }
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

/**
 * Mount the spike Host half. All effects are owned by the calling Cordis fiber.
 * @param ctx - Cordis context provided with at least `sessionProjections`.
 * @param config - optional probe configuration.
 */
export async function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config)
  const handle = await ctx.sessionProjections.register(createSpikeProjectionDefinition())
  let echoCount = 0
  writeProbe(cfg.probeFile, { event: 'apply', key: SPIKE_KEY, record: SPIKE_RECORD })

  ctx.effect(() => () => {
    writeProbe(cfg.probeFile, { event: 'dispose', key: SPIKE_KEY, record: SPIKE_RECORD, echoCount })
  }, 'dsh-plugin-ui-spike: probe')

  ctx.inject(['commands'], (scope) => {
    const commands = scope.get('commands')
    if (commands === undefined) return
    ctx.effect(() => commands.register({
      name: 'ui-spike',
      description: 'Increment the UI spike stub state for this session (wire projection roundtrip probe)',
      handler: (invocation) => {
        const session = invocation?.agent?.session
        if (session === undefined) return { kind: 'error', text: 'ui-spike: no session in invocation' }
        const current = handle.stateOf(session)
        const next = { count: current.count + 1, lastAction: 'host-command', updatedAt: Date.now() }
        const recordSeq = appendPluginRecord(session, SPIKE_RECORD, next)
        return {
          kind: 'success',
          text: 'ui-spike: count=' + String(next.count) + ' (record seq ' + String(recordSeq) + ')',
          ...(Number.isSafeInteger(recordSeq) ? { sourceEventSeq: recordSeq } : {}),
        }
      },
    }), 'dsh-plugin-ui-spike: host command')
  })

  ctx.inject(['webServer'], (scope) => {
    const server = scope.get('webServer')
    if (server === undefined) return
    ctx.effect(() => server.register({
      kind: 'exact',
      path: INFO_PATH,
      resource: async () => jsonResponse({
        ok: true,
        plugin: name,
        key: SPIKE_KEY,
        record: SPIKE_RECORD,
        command: 'ui-spike',
        echoCount,
      }),
    }), 'dsh-plugin-ui-spike: info route')

    ctx.effect(() => server.register({
      kind: 'exact',
      path: ECHO_PATH,
      handler: async (request, response) => {
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'POST', 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, error: 'POST only' }))
          return
        }
        let raw = ''
        for await (const chunk of request) raw += new TextDecoder().decode(chunk)
        let received = null
        if (raw.trim() !== '') {
          try {
            received = JSON.parse(raw)
          } catch {
            response.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
            response.end(JSON.stringify({ ok: false, error: 'body must be JSON' }))
            return
          }
        }
        echoCount += 1
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify({
          ok: true,
          plugin: name,
          marker: 'ui-spike',
          received,
          hostCount: echoCount,
          at: Date.now(),
        }))
      },
    }), 'dsh-plugin-ui-spike: echo route')
  })
}
