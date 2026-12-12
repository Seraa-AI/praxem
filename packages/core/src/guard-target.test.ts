import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { definePluginExtension } from './extension'
import type { Principal } from './context'
import type { Guard, GuardContext } from './guard'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'
import { defaultTopicScheme } from './topics'

const member = { orgId: 'acme', userId: 'ana', kind: 'member' } satisfies Principal
const party = { orgId: 'acme', userId: 'pat', kind: 'party' } satisfies Principal

/** Who may read a resource beyond the firm's own members. */
const audience = definePluginExtension({
  id: 'test.audience',
  targets: ['resource'],
  schema: z.enum(['members', 'parties']),
})

const Note = z.object({ id: z.string(), title: z.string() })
const Participant = z.object({ id: z.string(), name: z.string() })

function setup(guard: Guard) {
  const notes = definePlugin({
    id: 'notes',
    guards: [guard],
    resources: (resource) => ({
      note: resource({
        schema: Note,
        extensions: [audience('parties')],
        list: async () => ({ items: [{ id: 'n1', title: 'Brief' }] }),
        resolve: async (ids) => ids.map((id) => ({ id, title: 'Brief' })),
        // Lists of the firm's own filing, named after a matter.
        collections: { owns: (name) => name.startsWith('filed:') },
      }),
      participant: resource({
        schema: Participant,
        list: async () => ({ items: [{ id: 'p1', name: 'Pat' }] }),
        resolve: async (ids) => ids.map((id) => ({ id, name: 'Pat' })),
      }),
    }),
    actions: (action) => ({ rename: action({ execute: () => undefined }) }),
  })
  return createRuntime({
    app: defineApp({ plugins: [notes] }),
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    log: silentSink,
  })
}

describe('what a guard sees', () => {
  it('names the resource a discovery read targets, and the list a watch does', async () => {
    const seen: Array<Pick<GuardContext, 'resource' | 'collection'> & { id: string }> = []
    const recording: Guard = ({ invocation, resource, collection }) => {
      seen.push({
        id: invocation.id,
        ...(resource ? { resource } : {}),
        ...(collection ? { collection } : {}),
      })
      return true
    }
    const runtime = setup(recording)
    // A list watch is guarded as `note.list` too; `at` finds the read, not the watch.
    const at = (id: string) =>
      seen.find((entry) => entry.id === id && entry.collection === undefined)

    await runtime.invoke('notes.rename', undefined, { principal: member })
    await runtime.list('note', {}, { principal: member })
    await runtime.resolve('note', ['n1'], { principal: member })
    await runtime.canObserve(member, defaultTopicScheme.collection('filed:42'))

    // An action names no resource.
    expect(at('notes.rename')).toEqual({ id: 'notes.rename' })
    expect(at('note.list')?.resource?.type).toBe('note')
    expect(at('note.resolve')?.resource?.type).toBe('note')
    // A watch of a list names the list, with the resource that owns it.
    const watch = seen.find((entry) => entry.collection !== undefined)
    expect(watch?.collection).toEqual({ name: 'filed:42' })
    expect(watch?.resource?.type).toBe('note')

    // What a caller is shown asks the same guards, with the same resource.
    await runtime.projectExtensions(member)
    expect(at('participant.list')?.resource?.type).toBe('participant')
  })
})

describe('a rule per resource', () => {
  // Seraa's: members see everything; parties see what a resource opens to
  // them, and never the firm's own filing lists.
  const membersUnlessOpened: Guard = ({ principal, resource, collection }) => {
    if (principal.kind === 'member') return true
    if (!resource) return true
    if (collection?.name.startsWith('filed:')) return false
    return audience.get(resource) === 'parties'
  }

  it('opens one resource of a plugin to parties and keeps another closed', async () => {
    const runtime = setup(membersUnlessOpened)

    await expect(runtime.list('note', {}, { principal: party })).resolves.toMatchObject({
      items: [{ id: 'n1' }],
    })
    await expect(runtime.list('participant', {}, { principal: party })).rejects.toThrow()
    await expect(runtime.list('participant', {}, { principal: member })).resolves.toMatchObject({
      items: [{ id: 'p1' }],
    })
  })

  it('lets a party watch an opened record but not the firm’s filing list of its type', async () => {
    const runtime = setup(membersUnlessOpened)

    expect(await runtime.canObserve(party, defaultTopicScheme.resource('note', 'n1'))).toBe(true)
    expect(await runtime.canObserve(party, defaultTopicScheme.resource('participant', 'p1'))).toBe(
      false,
    )
    expect(await runtime.canObserve(party, defaultTopicScheme.collection('filed:42'))).toBe(false)
    expect(await runtime.canObserve(member, defaultTopicScheme.collection('filed:42'))).toBe(true)
  })
})

describe('a list watch, at its edges', () => {
  it('passes on a keyed list with its key, and names a type’s change feed as its own list', async () => {
    const seen: Array<GuardContext['collection']> = []
    const runtime = setup(({ collection }) => {
      if (collection) seen.push(collection)
      return true
    })

    await runtime.canObserve(member, defaultTopicScheme.collection('filed:42', 'k1'))
    await runtime.canObserve(member, defaultTopicScheme.type(member.orgId, 'note'))

    expect(seen).toEqual([{ name: 'filed:42', key: 'k1' }, { name: 'note.list' }])
  })

  it('asks every resource that claims a list, each with its own, and one refusal wins', async () => {
    const asked: string[] = []
    const opened: Guard = ({ principal, resource }) => {
      if (resource) asked.push(resource.type)
      if (principal.kind === 'member') return true
      return resource !== undefined && audience.get(resource) === 'parties'
    }
    // Two types claim `shared:` lists; only one is opened to parties.
    const runtime = createRuntime({
      app: defineApp({
        plugins: [
          definePlugin({
            id: 'docs',
            guards: [opened],
            resources: (resource) => ({
              memo: resource({
                schema: Note,
                extensions: [audience('parties')],
                collections: { owns: (name) => name.startsWith('shared:') },
              }),
              ledger: resource({
                schema: Note,
                collections: { owns: (name) => name.startsWith('shared:') },
              }),
            }),
          }),
        ],
      }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    expect(await runtime.canObserve(party, defaultTopicScheme.collection('shared:1'))).toBe(false)
    expect([...new Set(asked)].sort()).toEqual(['ledger', 'memo'])
    expect(await runtime.canObserve(member, defaultTopicScheme.collection('shared:1'))).toBe(true)
  })
})
