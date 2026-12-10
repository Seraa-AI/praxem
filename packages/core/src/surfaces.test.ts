import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import type { Guard } from './guard'
import { createMemoryIdempotencyStore } from './idempotency'
import { silentSink } from './logger'
import { defineApp, definePlugin } from './plugin'
import { createRuntime } from './runtime'

const principal = { orgId: 'org_1', userId: 'u1' }
const outsider = { orgId: 'org_1', userId: 'blocked' }

let written = 0
const seen: string[] = []

const notBlocked: Guard = ({ principal }) => principal.userId !== 'blocked'
const recordSurface: Guard = ({ invocation }) => {
  seen.push(invocation.surface)
  return true
}

const notes = definePlugin({
  id: 'notes',
  actions: (action) => ({
    // No `surfaces`: the default, which leaves MCP out.
    list: action({ effect: 'read', execute: () => ['n1'] }),
    // Offered to the app's people and to outside agents, not the in-app model.
    export: action({
      surfaces: ['ui', 'mcp'],
      effect: 'read',
      guards: [notBlocked],
      execute: async (_input, ctx) => {
        await ctx.invoke('notes.audit', undefined)
        return 'exported'
      },
    }),
    // Reached only through `export`, as server code.
    audit: action({ guards: [recordSurface], execute: () => true }),
    write: action({
      surfaces: ['mcp'],
      input: z.object({ title: z.string() }),
      execute: () => {
        written += 1
        return written
      },
    }),
  }),
})

const app = defineApp({ plugins: [notes] })

function runtime() {
  written = 0
  seen.length = 0
  return createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
}

const ids = (tools: { id: string }[]) => tools.map((t) => t.id).sort()

describe('surfaces', () => {
  it('leaves an action without surfaces off MCP, and as it was everywhere else', async () => {
    const rt = runtime()
    expect(ids(await rt.tools({ principal }))).toEqual(['notes.audit', 'notes.list'])
    expect(ids(await rt.tools({ principal, surface: 'mcp' }))).toEqual([
      'notes.export',
      'notes.write',
    ])
    expect(await rt.can(principal, 'notes.list', { remote: true })).toBe(true)
    expect(await rt.can(principal, 'notes.list', { surface: 'mcp', remote: true })).toBe(false)
  })

  it('answers a remote call from an unlisted surface as if the action did not exist', async () => {
    const rt = runtime()
    await expect(
      rt.invoke('notes.list', undefined, { principal, surface: 'mcp', remote: true }),
    ).rejects.toMatchObject({ code: 'not_found' })
    await expect(
      rt.invoke('notes.write', { title: 't' }, { principal, remote: true }),
    ).rejects.toMatchObject({ code: 'not_found' })
    expect(written).toBe(0)

    const manifest = await rt.manifest(principal, { remote: true })
    expect(manifest.map((entry) => entry.id)).not.toContain('notes.write')
  })

  it('does not refuse server code: nested calls reach unlisted actions and keep the surface', async () => {
    const rt = runtime()
    const [exported] = (await rt.tools({ principal, surface: 'mcp' })).filter(
      (t) => t.id === 'notes.export',
    )
    expect(await exported!.call(undefined)).toBe('exported')
    expect(seen).toEqual(['mcp'])
  })

  it('still asks the guards, as the surface the tools were asked for', async () => {
    const rt = runtime()
    expect(ids(await rt.tools({ principal: outsider, surface: 'mcp' }))).toEqual(['notes.write'])
  })

  it('runs a retried tool call once under its request key', async () => {
    const rt = runtime()
    const [write] = (await rt.tools({ principal, surface: 'mcp' })).filter(
      (t) => t.id === 'notes.write',
    )
    expect(await write!.call({ title: 't' }, { requestKey: 'k1' })).toBe(1)
    expect(await write!.call({ title: 't' }, { requestKey: 'k1' })).toBe(1)
    expect(written).toBe(1)
  })

  it('takes only known surfaces', () => {
    definePlugin({
      id: 'typed',
      actions: (action) => ({
        // @ts-expect-error not a surface
        bad: action({ surfaces: ['email'], execute: () => true }),
      }),
    })
  })
})
