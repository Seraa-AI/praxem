import type { ResourceRefWire } from '@noda/protocol'
import type { ProjectionRecord } from './outbox'
import { spreadIf } from './optional'
import { defaultTopicScheme, type TopicScheme } from './topics'

/** Something changed that no action wrote: a record, or a list. */
export type ExternalChange = { resource: ResourceRefWire } | { collection: string; key?: string }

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
  return changes.map((change): ProjectionRecord => {
    const base = {
      kind: 'projection',
      id: `ann_${crypto.randomUUID()}`,
      invocationId,
      createdAt,
    } as const
    if ('resource' in change) {
      return {
        ...base,
        topic: topics.resource(change.resource.type, change.resource.id),
        frame: { t: 'resource.invalidated', resource: change.resource },
      }
    }
    return {
      ...base,
      topic: topics.collection(change.collection, change.key),
      frame: {
        t: 'collection.invalidated',
        collection: change.collection,
        ...spreadIf('key', change.key),
      },
    }
  })
}
