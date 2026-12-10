import { z } from 'zod'

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(8080),
  DATABASE_URL: z.string().optional(),
  ACCESS_TOKEN_SECRET: z.string().min(16).default('dev-access-secret-change-me-please'),
  ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(900),
  REFRESH_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(60 * 60 * 24 * 30),
  COOKIE_SECURE: z
    .string()
    .default('false')
    .transform((v) => v === 'true'),
  CORS_ORIGINS: z.string().default('http://localhost:5173'),
  TRUST_PROXY: z.string().default('false'),
  APP_DOMAIN: z.string().default('zut.local'),
  PREVIEW_DOMAIN: z.string().default('preview.zut.local'),
  REGION: z.string().default('local-1'),
  WORKER_POLL_MS: z.coerce.number().int().positive().default(1000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_WINDOW_SEC: z.coerce.number().int().positive().default(60),
  REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  MAX_JSON_BODY_BYTES: z.coerce.number().int().positive().default(2 * 1024 * 1024),
  MAX_FILE_BYTES: z.coerce.number().int().positive().default(25 * 1024 * 1024),
})

export type TrustProxy = boolean | string[]

export interface Config {
  env: 'development' | 'test' | 'production'
  host: string
  port: number
  databaseUrl?: string
  accessTokenSecret: string
  accessTokenTtlSec: number
  refreshTokenTtlSec: number
  cookieSecure: boolean
  corsOrigins: string[]
  trustProxy: TrustProxy
  appDomain: string
  previewDomain: string
  region: string
  workerPollMs: number
  rateLimitMax: number
  authRateLimitMax: number
  rateLimitWindowSec: number
  requestTimeoutMs: number
  maxJsonBodyBytes: number
  maxFileBytes: number
}

function parseTrustProxy(value: string): TrustProxy {
  if (value === 'true') return true
  if (value === 'false' || value === '') return false
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = EnvSchema.parse(env)
  const origins = parsed.CORS_ORIGINS.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return {
    env: parsed.NODE_ENV,
    host: parsed.HOST,
    port: parsed.PORT,
    databaseUrl: parsed.DATABASE_URL,
    accessTokenSecret: parsed.ACCESS_TOKEN_SECRET,
    accessTokenTtlSec: parsed.ACCESS_TOKEN_TTL_SEC,
    refreshTokenTtlSec: parsed.REFRESH_TOKEN_TTL_SEC,
    cookieSecure: parsed.COOKIE_SECURE,
    corsOrigins: origins.length ? origins : ['http://localhost:5173'],
    trustProxy: parseTrustProxy(parsed.TRUST_PROXY),
    appDomain: parsed.APP_DOMAIN,
    previewDomain: parsed.PREVIEW_DOMAIN,
    region: parsed.REGION,
    workerPollMs: parsed.WORKER_POLL_MS,
    rateLimitMax: parsed.RATE_LIMIT_MAX,
    authRateLimitMax: parsed.AUTH_RATE_LIMIT_MAX,
    rateLimitWindowSec: parsed.RATE_LIMIT_WINDOW_SEC,
    requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
    maxJsonBodyBytes: parsed.MAX_JSON_BODY_BYTES,
    maxFileBytes: parsed.MAX_FILE_BYTES,
  }
}
