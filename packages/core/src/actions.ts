import { newId, shortId } from '@orcagram/shared'
import type { Button } from './ports/messenger.js'
import type { ActionKind, Store, StoredAction } from './ports/store.js'
import type { Clock } from './ports/transcriber.js'

const PREFIX = 'a:'

export type ActionLookup =
  | { status: 'ok'; action: StoredAction }
  | { status: 'expired'; action: StoredAction }
  | { status: 'used'; action: StoredAction }
  | { status: 'unknown' }

/** One-time, expiring inline buttons. Pressing one button of a group retires the whole group. */
export class ActionRegistry {
  constructor(private readonly deps: { store: Store; clock: Clock; ttlSec: () => number }) {}

  group(): ActionGroup {
    return new ActionGroup(this, newId())
  }

  create(
    groupId: string,
    kind: ActionKind,
    label: string,
    payload: Record<string, unknown>,
    ttlSec?: number,
  ): Button {
    const now = this.deps.clock.now()
    const action: StoredAction = {
      id: shortId(14),
      groupId,
      kind,
      label,
      payload,
      createdAt: now,
      expiresAt: now + (ttlSec ?? this.deps.ttlSec()) * 1000,
      usedAt: null,
      messageId: null,
    }
    this.deps.store.saveAction(action)
    return { text: label, data: `${PREFIX}${action.id}` }
  }

  lookup(data: string): ActionLookup {
    if (!data.startsWith(PREFIX)) return { status: 'unknown' }
    const action = this.deps.store.getAction(data.slice(PREFIX.length))
    if (!action) return { status: 'unknown' }
    if (action.usedAt !== null) return { status: 'used', action }
    if (action.expiresAt < this.deps.clock.now()) return { status: 'expired', action }
    return { status: 'ok', action }
  }

  /** Atomically retires the action's group; false when another press won the race. */
  consume(action: StoredAction): boolean {
    return this.deps.store.consumeActionGroup(action.groupId, this.deps.clock.now())
  }
}

export class ActionGroup {
  constructor(
    private readonly registry: ActionRegistry,
    readonly id: string,
  ) {}

  button(kind: ActionKind, label: string, payload: Record<string, unknown> = {}, ttlSec?: number): Button {
    return this.registry.create(this.id, kind, label, payload, ttlSec)
  }
}
