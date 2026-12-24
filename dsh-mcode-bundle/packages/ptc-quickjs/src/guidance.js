/**
 * Pure system-prompt guidance section for PTC turns.
 *
 * Mirrors official upstream's PTC section: explains the relationship between
 * run_code, top-level control tools, and the ordinary tools actually exposed
 * inside the program this turn. Guidance is generated from the actual exposed
 * child/control tool names so it never claims a missing native tool such as
 * bash/read/grep/glob is available, and it keeps direct-tool wording elsewhere
 * in the prompt from contradicting the real PTC view.
 * @module dsh-plugin-ptc-quickjs/src/guidance
 */

export const PTC_GUIDANCE_SECTION_NAME = 'ptc-guidance'
export const PTC_GUIDANCE_SECTION_ORDER = 900

function uniqueNames(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .filter((name) => typeof name === 'string' && name.length > 0))].sort()
}

function normalizeExposure(input) {
  if (Array.isArray(input)) return { childToolNames: uniqueNames(input), controlToolNames: [] }
  if (input !== null && typeof input === 'object') {
    return {
      childToolNames: uniqueNames(input.childToolNames),
      controlToolNames: uniqueNames(input.controlToolNames),
    }
  }
  return { childToolNames: [], controlToolNames: [] }
}

/**
 * Build the PTC system prompt guidance for the tools actually exposed.
 * Accepts either an array of child tool names or
 * { childToolNames, controlToolNames }.
 */
export function buildPtcSystemGuidance(input) {
  const { childToolNames, controlToolNames } = normalizeExposure(input)
  const childSet = new Set(childToolNames)
  const controlSet = new Set(controlToolNames)
  const lines = [
    'Programmatic tool calling (PTC) is active in this turn.',
    'Only `run_code` and visible top-level control tools are available as top-level tools.',
  ]
  if (controlToolNames.length > 0) {
    lines.push(
      'Visible top-level control tools in this turn: ' + controlToolNames.join(', ') + '. ' +
      'Call them directly as top-level tools, never inside `run_code`.',
    )
  } else {
    lines.push('No additional top-level control tools are visible in this turn.')
  }
  if (childToolNames.length > 0) {
    lines.push(
      'Tools callable inside `run_code` in this turn: ' + childToolNames.join(', ') + '. ' +
      'Where the surrounding prompt describes using one of these tools, call it inside `run_code` as `await tools.<name>(args)`; ' +
      'do not assume any unlisted tool is available.',
    )
  } else {
    lines.push(
      'No ordinary tools are callable inside `run_code` in this turn; ' +
      'do not assume that a tool named elsewhere in the prompt is available or emulate it.',
    )
  }
  if (childSet.has('bash')) {
    lines.push(
      'Shell work uses `tools.bash` inside `run_code`; the default tool pipeline keeps its own timeout and background/monitor handling. ' +
      'When `tools.bash` is listed, it is dsh\'s official bash tool for builds, tests, git and shell work: pass `description` and `command` ' +
      '(optional `timeoutMs`, `workdir`, `run_in_background`; `sandbox_permissions`/`justification` only when offered), read the structured result ' +
      '(`stdout`/`stderr`, `exitCode`, `signal`, `timedOut`, `timeoutMs`, `sandbox {mode, denied}`) and its readable `[exit code: N]`, ' +
      '`[timed out after ...ms]`, and `[sandbox: file access denied under <mode> mode]` markers, obey `sandbox.denied: true` as a policy denial, ' +
      'and follow a command promoted to a background job by event via `job_output` or one `wait`/`monitor` source job ' +
      '(monitor TTL default 1800000ms), never by polling.',
    )
  } else {
    lines.push(
      'When no bash tool is listed above, shell execution is not available in this turn; do not substitute another runtime or tool call for it.',
    )
  }
  if (controlSet.has('search_tools')) {
    lines.push(
      'Deferred candidate tools discovered through `search_tools` become callable inside `run_code` on the next model step in this turn; ' +
      'activated deferred tools are not added to `run_code\'s` fixed declaration.',
    )
  }
  if (childSet.has('wait') || childSet.has('monitor') || childSet.has('job_output') || childSet.has('bash')) {
    lines.push(
      'If a `run_code` program or a background job keeps running, continue independent work instead of waiting or polling; ' +
      'check it once with the available `wait` (kind monitor or job) or `job_output`, and watch real job progress with `monitor` source job, ' +
      'never with a shell heartbeat loop.',
    )
  }
  lines.push(
    'Do not attempt `node:fs`, `import`, `fetch`, or internal sandbox globals such as `__hostCall`; use only the tools listed above for file and shell work. ' +
    'Do not use `node:child_process` or `cua_run_code` as a shell/file substitute, or any other runtime workaround.',
    'Every permission, approval, and sandbox denial must be obeyed and reported as the readable reason returned by dsh; ' +
    'do not retry the blocked action through another tool, runtime, or channel.',
  )
  return lines.join(' ')
}
