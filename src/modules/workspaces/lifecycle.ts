export const PHASES = [
  'Creating',
  'Initialising',
  'InstallingDependencies',
  'Running',
  'Idle',
  'Suspending',
  'Suspended',
  'Resuming',
  'Stopping',
  'Failed',
  'Archived',
] as const

export type Phase = (typeof PHASES)[number]
export type DesiredState = 'running' | 'suspended' | 'archived' | 'deleted'
export type WakePolicy = 'auto' | 'manual'
export type WorkspaceAction = 'start' | 'suspend' | 'stop' | 'restore' | 'reprovision'

const TRANSITIONS: Record<Phase, Phase[]> = {
  Creating: ['Initialising', 'Failed'],
  Initialising: ['InstallingDependencies', 'Failed'],
  InstallingDependencies: ['Running', 'Failed'],
  Running: ['Idle', 'Suspending', 'Stopping', 'Failed'],
  Idle: ['Running', 'Suspending', 'Stopping', 'Failed'],
  Suspending: ['Suspended', 'Failed'],
  Suspended: ['Resuming', 'Archived', 'Failed'],
  Resuming: ['Running', 'Failed'],
  Stopping: ['Suspended', 'Failed'],
  Failed: ['Resuming', 'Archived'],
  Archived: ['Resuming'],
}

export function canTransition(from: Phase, to: Phase): boolean {
  return TRANSITIONS[from]?.includes(to) ?? false
}

export function assertTransition(from: Phase, to: Phase): void {
  if (!canTransition(from, to)) {
    throw new Error(`invalid workspace phase transition ${from} -> ${to}`)
  }
}

export const STARTABLE: Phase[] = ['Suspended', 'Archived', 'Failed']
export const STOPPABLE: Phase[] = ['Running', 'Idle']

export interface ActionPlan {
  desiredState: DesiredState
  wakePolicy: WakePolicy
  phase: Phase
  reservePlacement: boolean
  releasePlacement: boolean
  job?: 'workspace.start' | 'workspace.suspend' | 'workspace.reprovision'
}

export function planAction(
  action: WorkspaceAction,
  current: { phase: Phase; desiredState: DesiredState; wakePolicy: WakePolicy },
): ActionPlan | null {
  switch (action) {
    case 'start':
    case 'restore': {
      if (current.desiredState === 'deleted') return null
      if (STARTABLE.includes(current.phase)) {
        return {
          desiredState: 'running',
          wakePolicy: 'auto',
          phase: 'Resuming',
          reservePlacement: true,
          releasePlacement: false,
          job: 'workspace.start',
        }
      }
      if (current.phase === 'Creating') {
        return {
          desiredState: 'running',
          wakePolicy: 'auto',
          phase: 'Creating',
          reservePlacement: true,
          releasePlacement: false,
          job: 'workspace.start',
        }
      }
      return null
    }
    case 'suspend': {
      if (!STOPPABLE.includes(current.phase)) return null
      return {
        desiredState: 'suspended',
        wakePolicy: 'auto',
        phase: 'Suspending',
        reservePlacement: false,
        releasePlacement: true,
        job: 'workspace.suspend',
      }
    }
    case 'stop': {
      if (!STOPPABLE.includes(current.phase)) return null
      return {
        desiredState: 'suspended',
        wakePolicy: 'manual',
        phase: 'Stopping',
        reservePlacement: false,
        releasePlacement: true,
        job: 'workspace.suspend',
      }
    }
    case 'reprovision': {
      if (current.desiredState === 'deleted') return null
      return {
        desiredState: 'running',
        wakePolicy: 'auto',
        phase: 'Creating',
        reservePlacement: true,
        releasePlacement: false,
        job: 'workspace.reprovision',
      }
    }
  }
}
