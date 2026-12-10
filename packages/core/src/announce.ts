import type { ResourceRefWire } from '@praxem/protocol'
import type { ProjectionRecord } from './outbox'
import { spreadIf } from './optional'
import type { SessionMatch } from './resource'
import { defaultTopicScheme, type TopicScheme } from './topics'

/**
 * Something changed that no action wrote: a record, a list, or who may see
 * what. `revalidate` re-checks the live sockets it matches (`{}` is every
 * socket), for a write that granted or revoked access.
 */
export type ExternalChange =
  /**
   * With `orgId`, reads computed from the record's type in that organization
   * (`dependsOn`) are re-run too. Without it, only the record's watchers hear.
   */
  | { resource: ResourceRefWire; orgId?: string }
  | { collection: string; key?: string }
  | { revalidate: SessionMatch }

export interface AnnounceOptions {
  /** Must match the runtime's scheme; both default to the same one. */
  topics?: TopicScheme
  /**
   * Who wrote it, as the records' `invocationId`, so a delivered frame can be
   * traced to its writer the way an action's can. Defaults to `'external'`.
   */
  source?: string
}

/**
 * Outbox records announcing changes made outside any action.
 *
 * For a process that writes the same data without running the runtime, such
 * as a collaboration server saving a document's body: it appends these with
 * its own outbox, in the transaction that wrote the data, and a process
 * running the runtime delivers them.
 *
 * ```ts
 * await prisma.$transaction(async (tx) => {
 *   await tx.revision.create({ data: body })
 *   await outbox.append(announcements([{ resource: { type: 'note', id } }]), tx)
 * })
 * ```
 *
 * Always invalidations, never data. The writer cannot know what each reader
 * may see, or what version the runtime would assign, and an invalidation is
 * right whatever the answer: each client reads the record again as itself.
 */
export function announcements(
  changes: readonly ExternalChange[],
  options: AnnounceOptions = {},
): ProjectionRecord[] {
  const topics = options.topics ?? defaultTopicScheme
  const invocationId = options.source ?? 'external'
  const createdAt = new Date().toISOString()
  return changes.flatMap((change): ProjectionRecord[] => {
    const base = {
      kind: 'projection',
      id: `ann_${crypto.randomUUID()}`,
      invocationId,
      createdAt,
    } as const
    if ('revalidate' in change) {
      return [
        {
          ...base,
          topic: topics.sessionControl(),
          frame: {
            t: 'sessions.revalidate',
            ...spreadIf('orgId', change.revalidate.orgId),
            ...spreadIf('userId', change.revalidate.userId),
          },
        },
      ]
    }
    if ('resource' in change) {
      const { type } = change.resource
      return [
        {
          ...base,
          topic: topics.resource(type, change.resource.id),
          frame: { t: 'resource.invalidated', resource: change.resource },
        },
        ...(change.orgId === undefined
          ? []
          : [
              {
                ...base,
                id: `ann_${crypto.randomUUID()}`,
                topic: topics.type(change.orgId, type),
                frame: { t: 'type.changed', type },
              } satisfies ProjectionRecord,
            ]),
      ]
    }
    return [
      {
        ...base,
        topic: topics.collection(change.collection, change.key),
        frame: {
          t: 'collection.invalidated',
          collection: change.collection,
          ...spreadIf('key', change.key),
        },
      },
    ]
  })
}
