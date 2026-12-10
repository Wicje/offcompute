import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { canTransition, planAction } from '../src/modules/workspaces/lifecycle.js'

describe('workspace lifecycle', () => {
  it('allows the documented transitions', () => {
    assert.equal(canTransition('Creating', 'Initialising'), true)
    assert.equal(canTransition('Initialising', 'InstallingDependencies'), true)
    assert.equal(canTransition('InstallingDependencies', 'Running'), true)
    assert.equal(canTransition('Running', 'Suspending'), true)
    assert.equal(canTransition('Suspending', 'Suspended'), true)
    assert.equal(canTransition('Suspended', 'Resuming'), true)
    assert.equal(canTransition('Resuming', 'Running'), true)
  })

  it('rejects invalid transitions', () => {
    assert.equal(canTransition('Suspended', 'Running'), false)
    assert.equal(canTransition('Creating', 'Suspended'), false)
  })

  it('plans a start from suspended', () => {
    const plan = planAction('start', { phase: 'Suspended', desiredState: 'suspended', wakePolicy: 'manual' })
    assert.equal(plan?.phase, 'Resuming')
    assert.equal(plan?.reservePlacement, true)
    assert.equal(plan?.job, 'workspace.start')
  })

  it('plans a stop as a manual suspend', () => {
    const plan = planAction('stop', { phase: 'Running', desiredState: 'running', wakePolicy: 'auto' })
    assert.equal(plan?.desiredState, 'suspended')
    assert.equal(plan?.wakePolicy, 'manual')
    assert.equal(plan?.phase, 'Stopping')
    assert.equal(plan?.job, 'workspace.suspend')
  })

  it('refuses to suspend a suspended workspace', () => {
    assert.equal(planAction('suspend', { phase: 'Suspended', desiredState: 'suspended', wakePolicy: 'auto' }), null)
  })
})
