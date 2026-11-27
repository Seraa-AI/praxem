import { defineService } from '@noda/core'

/**
 * In memory, because these scenarios are about Noda's contract with Seraa and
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
}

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
          held.userId === approval.userId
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
  changedSince(account: string): { items: string[]; commit: () => void }
  createEvent(account: string, title: string): ProviderEvent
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
    const note = (account: string, id: string) =>
      void changed.set(account, [...(changed.get(account) ?? []), id])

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
        const items = changed.get(account) ?? []
        return { items, commit: () => void changed.set(account, []) }
      },
      createEvent: (account, title) => {
        const event = { id: `evt_${eventsOf(account).length + 1}`, title }
        eventsOf(account).push(event)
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

export const eventMirror = defineService({
  name: 'event-mirror',
  kind: 'database',
  start: (): MirroredEvent[] => [],
})
