/**
 * Type-level acceptance for the store/resource relationship. Checked by
 * `tsc --noEmit` during `pnpm typecheck`; vitest ignores it (the name is
 * `.test-d.ts`, not `.test.ts`).
 *
 * Every negative is a `@ts-expect-error`, which falsifies itself: the moment a
 * narrow store stops being rejected, the directive becomes unused and the build
 * fails.
 *
 * The rule under test, in one line: **a store must be total over the resource
 * it serves.** The row may be wider — that is the normal case, and the reason
 * this is not "does the schema match the database". It may never be narrower.
 *
 * Each case is written twice, inline and through a generic helper. That is not
 * padding. The first mechanism tried for this — tying `Stores` and `Resources`
 * at `definePlugin` — fired for a store written inline and silently passed for
 * the identical store returned by a helper, because the two halves arrived from
 * two different properties and `Stores` quietly fell back to its default. A
 * check that depends on how the expression was written is worse than no check,
 * so both forms are asserted here to keep that from coming back.
 */
import { z } from 'zod'
import { memoryStore } from './memory-store'

const NoteSchema = z.object({
  id: z.string(),
  title: z.string(),
  createdAt: z.string(),
})

interface CompleteNote {
  id: string
  title: string
  createdAt: string
}

/** A row as it actually lives: wider than the resource, on purpose. */
interface NoteRow extends CompleteNote {
  /** Never reaches a client, and the resource schema does not mention it. */
  embedding: number[]
  deletedAt: string | null
}

/** What a summary store would return — and what must not compile. */
interface NoteSummary {
  id: string
  title: string
}

type Input = { title: string }

/** Builds an `insert` whose return type comes from a type parameter. */
declare function inserting<T>(sample: T): (input: Input, meta: { id: string; now: string }) => T

// A store producing exactly the resource is total over it.
memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  insert: (input: Input, meta): CompleteNote => ({
    id: meta.id,
    title: input.title,
    createdAt: meta.now,
  }),
})

// A row carrying columns the schema never mentions still satisfies it. This is
// the case the rule exists to permit: embeddings, soft-delete flags and lock
// tokens belong in the row and must never reach a client.
memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  insert: (input: Input, meta): NoteRow => ({
    id: meta.id,
    title: input.title,
    createdAt: meta.now,
    embedding: [],
    deletedAt: null,
  }),
})

memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  // @ts-expect-error a summary store cannot produce a complete note
  insert: (input: Input, meta): NoteSummary => ({ id: meta.id, title: input.title }),
})

// The same three again, built through a generic helper.
memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  insert: inserting({} as CompleteNote),
})

memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  insert: inserting({} as NoteRow),
})

memoryStore('notes', {
  resourceType: 'note',
  serves: NoteSchema,
  // @ts-expect-error a summary store cannot produce a complete note, however it was built
  insert: inserting({} as NoteSummary),
})
