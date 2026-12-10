import type { Queryable } from '../db/database.js'
import { uuidv7 } from '../lib/ids.js'

export interface DomainEvent {
  id: string
  aggregate: string
  type: string
  subjectId?: string
  payload: Record<string, unknown>
  createdAt: Date
}

export type EventListener = (event: DomainEvent) => void

export class EventBus {
  private readonly listeners = new Set<EventListener>()

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(event: DomainEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        void 0
      }
    }
  }
}

export interface EmitInput {
  aggregate: string
  type: string
  subjectId?: string
  payload?: Record<string, unknown>
}

export async function emitEvent(q: Queryable, bus: EventBus | undefined, input: EmitInput): Promise<DomainEvent> {
  const event: DomainEvent = {
    id: uuidv7(),
    aggregate: input.aggregate,
    type: input.type,
    subjectId: input.subjectId,
    payload: input.payload ?? {},
    createdAt: new Date(),
  }
  await q.query(
    'INSERT INTO outbox_events (id, aggregate, type, subject_id, payload) VALUES ($1, $2, $3, $4, $5)',
    [event.id, event.aggregate, event.type, event.subjectId ?? null, JSON.stringify(event.payload)],
  )
  bus?.publish(event)
  return event
}
