export interface Cursor {
  createdAt: string
  id: string
}

export function encodeCursor(value: Cursor): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

export function decodeCursor(cursor: string): Cursor {
  const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Partial<Cursor>
  if (typeof parsed.createdAt !== 'string' || typeof parsed.id !== 'string') {
    throw new Error('invalid cursor')
  }
  return { createdAt: parsed.createdAt, id: parsed.id }
}

export function clampLimit(limit: number | undefined, fallback = 50, max = 100): number {
  if (!limit || limit < 1) return fallback
  return Math.min(limit, max)
}
