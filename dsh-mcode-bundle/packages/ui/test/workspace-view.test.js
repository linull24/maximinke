import test from 'node:test'
import assert from 'node:assert/strict'
import { workspacePathOf } from '../src/workspace-view.js'

test('workspacePathOf resolves the dsh 0.4 environment main directory when the registry entity has no path', () => {
  const registry = {
    environments: {
      mainDirectory(id) {
        if (id === 'env-1') return '/tmp/project-one'
        throw new Error('unknown environment')
      },
    },
  }
  assert.equal(workspacePathOf({ id: 'ws-1', defaultEnvironmentId: 'env-1' }, registry), '/tmp/project-one')
})

test('workspacePathOf keeps the direct path field used by dsh 0.3 and client WorkspaceView', () => {
  assert.equal(workspacePathOf({ id: 'ws-1', path: '/tmp/legacy' }, undefined), '/tmp/legacy')
  // A direct field wins even when a registry is present.
  assert.equal(workspacePathOf({ path: '/direct', defaultEnvironmentId: 'env-1' }, { environments: { mainDirectory: () => '/env' } }), '/direct')
})

test('workspacePathOf returns an empty path when environments or the environment record are unavailable', () => {
  assert.equal(workspacePathOf({ id: 'ws-1', defaultEnvironmentId: 'env-missing' }, { environments: { mainDirectory: () => { throw new Error('EnvironmentUnknownError') } } }), '')
  assert.equal(workspacePathOf({ id: 'ws-1', defaultEnvironmentId: 'env-1' }, {}), '')
  assert.equal(workspacePathOf(undefined, undefined), '')
})
