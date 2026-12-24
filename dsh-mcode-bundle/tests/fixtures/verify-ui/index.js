/**
 * 仅用于完整 dsh Web 验证的测试夹具。
 *
 * Ensures the isolated profile has real dsh Workspace rows for the temp
 * workspaces used by the deterministic UI scenarios. Not a production plugin;
 * registers no tools and changes no UI/plugin behavior.
 */

import { appendFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'

export const name = '@dsh-fixture/verify-ui'
export const inject = []

export const Config = z.object({
  workspacePath: z.string().default(''),
  workspaceTitle: z.string().default('UI Workspace'),
  secondaryWorkspacePath: z.string().default(''),
  secondaryWorkspaceTitle: z.string().default('Second Workspace'),
  probeFile: z.string().default(''),
})

function writeProbe(file, record) {
  if (!file) return
  try {
    appendFileSync(file, JSON.stringify({ fixture: name, time: Date.now(), ...record }) + '\n')
  } catch {
    // Diagnostics must never affect the host.
  }
}

export async function apply(ctx, config = {}) {
  const workspacePath = typeof config?.workspacePath === 'string' ? config.workspacePath : ''
  const workspaceTitle = typeof config?.workspaceTitle === 'string' ? config.workspaceTitle : 'UI Workspace'
  const secondaryWorkspacePath = typeof config?.secondaryWorkspacePath === 'string' ? config.secondaryWorkspacePath : ''
  const secondaryWorkspaceTitle = typeof config?.secondaryWorkspaceTitle === 'string' ? config.secondaryWorkspaceTitle : 'Second Workspace'
  const probeFile = typeof config?.probeFile === 'string' ? config.probeFile : ''
  writeProbe(probeFile, { event: 'apply', workspacePath, secondaryWorkspacePath })
  ctx.effect(() => () => {
    writeProbe(probeFile, { event: 'dispose' })
  }, 'verify-ui fixture probe')
  if (workspacePath === '') return
  ctx.inject(['workspaceRegistry'], (scope) => {
    const registry = scope.get?.('workspaceRegistry') ?? scope.workspaceRegistry
    if (registry === undefined || registry === null || typeof registry.create !== 'function') return
    const targets = [{ path: workspacePath, title: workspaceTitle }]
    if (secondaryWorkspacePath !== '') targets.push({ path: secondaryWorkspacePath, title: secondaryWorkspaceTitle })
    Promise.all(targets.map((target) => Promise.resolve(registry.create(target.path, target.title)).then((workspace) => {
      writeProbe(probeFile, {
        event: 'workspace-created',
        workspaceId: String(workspace?.id ?? workspace?.workspaceId ?? ''),
        title: String(workspace?.title ?? target.title),
        path: String(workspace?.path ?? target.path),
      })
    }, (error) => {
      writeProbe(probeFile, { event: 'workspace-create-failed', path: target.path, reason: error instanceof Error ? error.message : String(error) })
    }))).catch((error) => {
      writeProbe(probeFile, { event: 'workspace-create-failed', reason: error instanceof Error ? error.message : String(error) })
    })
  })
}
