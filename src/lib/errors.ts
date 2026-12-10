export interface ProblemField {
  path: string
  message: string
}

export interface ProblemHint {
  action: string
  label: string
}

export interface ProblemOptions {
  detail?: string
  fields?: ProblemField[]
  hint?: ProblemHint
  retryAfterSec?: number
  headers?: Record<string, string>
  extra?: Record<string, unknown>
}

export class ProblemError extends Error {
  readonly status: number
  readonly code: string
  readonly title: string
  readonly options: ProblemOptions

  constructor(status: number, code: string, title: string, options: ProblemOptions = {}) {
    super(options.detail ?? title)
    this.name = 'ProblemError'
    this.status = status
    this.code = code
    this.title = title
    this.options = options
  }
}

export const problems = {
  authRequired: (detail = 'Missing, expired or revoked credentials') =>
    new ProblemError(401, 'E_AUTH_REQUIRED', 'Authentication required', { detail }),
  forbidden: (detail = 'You are not permitted to perform this action') =>
    new ProblemError(403, 'E_FORBIDDEN', 'Forbidden', { detail }),
  notFound: (resource: string) =>
    new ProblemError(404, 'E_NOT_FOUND', 'Not found', { detail: `${resource} not found` }),
  conflict: (detail: string, options: ProblemOptions = {}) =>
    new ProblemError(409, 'E_STATE_CONFLICT', 'State conflict', { ...options, detail }),
  preconditionFailed: (detail = 'If-Match does not match the current resource') =>
    new ProblemError(412, 'E_PRECONDITION_FAILED', 'Precondition failed', { detail }),
  validation: (fields: ProblemField[], detail = 'Request validation failed') =>
    new ProblemError(422, 'E_VALIDATION', 'Validation failed', { detail, fields }),
  quotaExceeded: (detail: string) =>
    new ProblemError(402, 'E_QUOTA_EXCEEDED', 'Quota exceeded', { detail }),
  rateLimited: (retryAfterSec: number) =>
    new ProblemError(429, 'E_RATE_LIMITED', 'Rate limited', {
      detail: 'Too many requests',
      retryAfterSec,
    }),
  noCapacity: (etaSec: number) =>
    new ProblemError(503, 'E_NO_CAPACITY', 'No capacity', {
      detail: 'No node available to place this workspace',
      retryAfterSec: etaSec,
    }),
}

export function problemBody(err: ProblemError, instance?: string): Record<string, unknown> {
  return {
    type: `https://errors.${'zut'}.dev/${err.code}`,
    title: err.title,
    status: err.status,
    code: err.code,
    ...(err.options.detail ? { detail: err.options.detail } : {}),
    ...(instance ? { instance } : {}),
    ...(err.options.retryAfterSec !== undefined ? { retryAfterSec: err.options.retryAfterSec } : {}),
    ...(err.options.fields ? { fields: err.options.fields } : {}),
    ...(err.options.hint ? { hint: err.options.hint } : {}),
    ...(err.options.extra ?? {}),
  }
}
