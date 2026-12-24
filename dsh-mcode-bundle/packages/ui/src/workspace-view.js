/**
 * Workspace path mapping compatible with dsh 0.3 and 0.4.
 *
 * dsh 0.4 workspace registry records no longer expose a `path` getter: the
 * main directory of a Workspace comes from its default environment through
 * `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`. The
 * 0.3 host and the client wire WorkspaceView still carry `path` directly.
 */

export function workspacePathOf(workspace, registry) {
  const direct = typeof workspace?.path === 'string' ? workspace.path : ''
  if (direct !== '') return direct
  const environmentId = workspace?.defaultEnvironmentId
  const environments = registry?.environments
  if (environmentId !== undefined && environmentId !== null
    && environments !== undefined && environments !== null
    && typeof environments.mainDirectory === 'function') {
    try {
      const path = environments.mainDirectory(environmentId)
      if (typeof path === 'string') return path
    } catch {
      // A missing environment record leaves the path empty instead of failing the listing.
    }
  }
  return ''
}
