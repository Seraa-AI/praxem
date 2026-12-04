import { defineService } from '@praxem/core'

/**
 * The same value always gives the same string, whatever order its keys were
 * written in. What an approval is bound to, so "this call" means these
 * arguments and not merely this action.
 */
export function fingerprintOf(value: unknown): string {
  if (value === undefined) return 'undefined'
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  )
}

/**
 * In memory, because these scenarios are about Praxem's contract with Seraa and
 * not about Postgres. Each is a service rather than a module-level Map so the
 * app opens and closes it: a start after the last close begins empty, which is
 * what gives each test its own state.
 */

export interface ConnectionRow {
  id: string
  orgId: string
  userId: string
  pluginId: string
  account: string
}

export interface ConnectionTable {
  rows: ConnectionRow[]
  /** The connection a person may use for a plugin, the way Seraa's `findUsableForPlugin` asks. */
  usable(orgId: string, userId: string, pluginId: string): ConnectionRow | undefined
}

export const connectionTable = defineService({
  name: 'connections',
  kind: 'database',
  start: (): ConnectionTable => {
    const rows: ConnectionRow[] = []
    return {
      rows,
      usable: (orgId, userId, pluginId) =>
        rows.find(
          (row) => row.orgId === orgId && row.userId === userId && row.pluginId === pluginId,
        ),
    }
  },
})

/** An OAuth round trip in flight: who began it, for which plugin. */
export interface PendingConnection {
  orgId: string
  userId: string
  pluginId: string
  /**
   * Set as a cookie on the browser that began the round trip, and required back
   * at the callback. Without it, anyone holding a state could finish someone
   * else's consent — the OAuth CSRF that links a victim's account to an
   * attacker's user.
   */
  nonce: string
  /** After this the state is refused, finished or not. */
  expiresAt: number
}

/** How long a consent screen may sit open before its state is refused. */
export const PENDING_CONNECTION_TTL_MS = 10 * 60_000

export const pendingConnections = defineService({
  name: 'pending-connections',
  start: () => new Map<string, PendingConnection>(),
})

/** A person's agreement to one agent call, consumed by the call it names. */
export interface Approval {
  callId: string
  actionId: string
  orgId: string
  userId: string
  /** Of the validated arguments the person saw. A different input is a different call. */
  fingerprint: string
}

export interface Approvals {
  grant(approval: Approval): void
  /** Removes and reports the approval, so one agreement admits one call. */
  take(approval: Approval): boolean
}

export const approvals = defineService({
  name: 'approvals',
  start: (): Approvals => {
    const granted = new Map<string, Approval>()
    return {
      grant: (approval) => void granted.set(approval.callId, approval),
      take: (approval) => {
        const held = granted.get(approval.callId)
        const matches =
          held !== undefined &&
          held.actionId === approval.actionId &&
          held.orgId === approval.orgId &&
          held.userId === approval.userId &&
          held.fingerprint === approval.fingerprint
        // Read and removed in one synchronous step, so of two calls racing for
        // one approval exactly one wins. A store shared between processes needs
        // the same as one atomic operation — GETDEL, or DELETE ... RETURNING.
        if (matches) granted.delete(approval.callId)
        return matches
      },
    }
  },
})

export interface ProviderCalendar {
  id: string
  name: string
}

export interface ProviderEvent {
  id: string
  title: string
}

/** Google, as far as the scenarios need it: paged calendars and a change feed. */
export interface FakeGoogle {
  calendars(account: string, cursor?: string): { items: ProviderCalendar[]; nextCursor?: string }
  events(account: string): ProviderEvent[]
  /** Something changed on the provider's side, the way a webhook would announce. */
  addEvent(account: string, event: ProviderEvent): void
  changedSince(account: string): { items: string[]; cursor: string; commit: () => void }
  /**
   * Like Google's `requestId`: a create repeated under the same key returns the
   * event the first one made rather than making another.
   */
  createEvent(account: string, title: string, idempotencyKey?: string): ProviderEvent
}

const PAGE = 2

export const fakeGoogle = defineService({
  name: 'google',
  start: (): FakeGoogle => {
    const events = new Map<string, ProviderEvent[]>()
    const changed = new Map<string, string[]>()
    const eventsOf = (account: string) => {
      let list = events.get(account)
      if (!list) {
        list = []
        events.set(account, list)
      }
      return list
    }
    const byKey = new Map<string, ProviderEvent>()
    // Moves with every change, the way a history id does.
    const sequence = new Map<string, number>()
    const note = (account: string, id: string) => {
      changed.set(account, [...(changed.get(account) ?? []), id])
      sequence.set(account, (sequence.get(account) ?? 0) + 1)
    }

    return {
      calendars: (account, cursor) => {
        const all = ['Work', 'Court dates', 'Filing deadlines', 'Clients', 'Personal'].map(
          (name, index) => ({ id: `${account}:cal_${index + 1}`, name }),
        )
        const start = cursor ? Number(cursor) : 0
        const items = all.slice(start, start + PAGE)
        const next = start + PAGE
        return next < all.length ? { items, nextCursor: String(next) } : { items }
      },
      events: (account) => [...eventsOf(account)],
      addEvent: (account, event) => {
        eventsOf(account).push(event)
        note(account, event.id)
      },
      changedSince: (account) => {
        const items = [...(changed.get(account) ?? [])]
        // Removes what was read, and only that: a change noted while this pass
        // was applying belongs to the next one.
        const commit = () =>
          void changed.set(
            account,
            (changed.get(account) ?? []).filter((id) => !items.includes(id)),
          )
        return { items, cursor: String(sequence.get(account) ?? 0), commit }
      },
      createEvent: (account, title, idempotencyKey) => {
        const repeated = idempotencyKey ? byKey.get(`${account}:${idempotencyKey}`) : undefined
        if (repeated) return repeated
        const event = { id: `evt_${eventsOf(account).length + 1}`, title }
        eventsOf(account).push(event)
        if (idempotencyKey) byKey.set(`${account}:${idempotencyKey}`, event)
        // Our own writes appear in the provider's feed as anyone's do, which is
        // what lets the watcher repair a copy a failed local write left behind.
        note(account, event.id)
        return event
      },
    }
  },
})

/** Our copy of what the provider holds, per organization: what `sync` keeps current. */
export interface MirroredEvent {
  id: string
  orgId: string
  account: string
  title: string
}

export interface EventMirror {
  rows: MirroredEvent[]
  /**
   * Writes still to fail. A fault the scenarios inject, standing in for the
   * database refusing a write after the provider already accepted one.
   */
  faults: number
}

export const eventMirror = defineService({
  name: 'event-mirror',
  kind: 'database',
  start: (): EventMirror => ({ rows: [], faults: 0 }),
})
