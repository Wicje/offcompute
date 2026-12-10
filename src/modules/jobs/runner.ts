import type { JobService } from './service.js'
import type { WorkspaceService } from '../workspaces/service.js'

const WORKSPACE_JOB_KINDS = ['workspace.start', 'workspace.suspend', 'workspace.reprovision']

export class JobRunner {
  constructor(
    private readonly jobs: JobService,
    private readonly workspaces: WorkspaceService,
  ) {}

  static kinds(): string[] {
    return WORKSPACE_JOB_KINDS
  }

  async runOnce(workerId = 'worker-1'): Promise<boolean> {
    const job = await this.jobs.claim(workerId, WORKSPACE_JOB_KINDS)
    if (!job) return false
    try {
      if (!job.subject_id) throw new Error('workspace job without subject')
      switch (job.kind) {
        case 'workspace.start':
        case 'workspace.reprovision':
          await this.workspaces.runStartJob(job.subject_id)
          break
        case 'workspace.suspend':
          await this.workspaces.runSuspendJob(job.subject_id)
          break
        default:
          throw new Error(`unsupported job kind ${job.kind}`)
      }
      await this.jobs.complete(job.id)
    } catch (err) {
      await this.jobs.fail(job.id, err)
    }
    return true
  }
}
