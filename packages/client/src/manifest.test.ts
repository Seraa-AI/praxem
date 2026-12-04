import type { ActionManifestEntry, App } from '@praxem/core'
import { describe, expect, it } from 'vitest'
import { createClient } from './client'
import { httpTransport, type HttpTransport } from './transport'

const entry = (id: string): ActionManifestEntry => ({ id, describe: undefined, effect: 'mutate' })

/** A transport whose manifest answers are handed out one read at a time. */
function transport(answers: Array<() => Promise<ActionManifestEntry[]>>) {
  let reads = 0
  const http: HttpTransport = {
    call: async () => ({ data: null }),
    discover: async () => ({ items: [] }),
    manifest: () => {
      const answer = answers[reads++] ?? answers[answers.length - 1]
      if (!answer) throw new Error('no answer')
      return answer()
    },
  }
  return { http, reads: () => reads }
}

describe('the manifest', () => {
  it('is read once, and shared by every caller', async () => {
    const { http, reads } = transport([async () => [entry('notes.create')]])
    const client = createClient<App>({ http })

    const [first, second] = await Promise.all([client.manifest(), client.manifest()])
    expect(first).toEqual([entry('notes.create')])
    expect(second).toBe(first)
    expect(await client.can('notes.create')).toBe(true)
    expect(await client.can('notes.delete')).toBe(false)
    expect(reads()).toBe(1)
  })

  it('is read again after reset, for the new principal', async () => {
    const { http, reads } = transport([
      async () => [entry('approvals.decide')],
      async () => [entry('notes.create')],
    ])
    const client = createClient<App>({ http })
    expect(await client.can('approvals.decide')).toBe(true)

    let told = 0
    client.onManifestChange(() => told++)
    client.reset()
    expect(told).toBe(1)
    expect(await client.can('approvals.decide')).toBe(false)
    expect(reads()).toBe(2)
  })

  it("never answers with the previous principal's manifest when a reset lands mid-read", async () => {
    let finishOld: (actions: ActionManifestEntry[]) => void = () => {}
    const { http } = transport([
      () => new Promise((resolve) => (finishOld = resolve)),
      async () => [entry('notes.create')],
    ])
    const client = createClient<App>({ http })
    const asked = client.manifest()

    client.reset()
    finishOld([entry('approvals.decide')])
    expect(await asked).toEqual([entry('notes.create')])
  })

  it('reads again after a failed read', async () => {
    const { http } = transport([
      async () => {
        throw new Error('offline')
      },
      async () => [entry('notes.create')],
    ])
    const client = createClient<App>({ http })
    await expect(client.manifest()).rejects.toThrow('offline')
    expect(await client.can('notes.create')).toBe(true)
  })

  it('says so when the transport cannot read one', async () => {
    const client = createClient<App>({
      http: { call: async () => ({ data: null }), discover: async () => ({ items: [] }) },
    })
    await expect(client.manifest()).rejects.toThrow(/cannot read the manifest/)
  })
})

describe('httpTransport.manifest', () => {
  it('reads GET /actions, as the server serves it', async () => {
    const requests: string[] = []
    const http = httpTransport('/api', {
      fetch: async (url, init) => {
        requests.push(`${init?.method ?? 'GET'} ${String(url)}`)
        return Response.json({ actions: [{ id: 'notes.create', effect: 'mutate' }] })
      },
    })
    expect(await http.manifest?.()).toEqual([{ id: 'notes.create', effect: 'mutate' }])
    expect(requests).toEqual(['GET /api/actions'])
  })

  it('refuses a body that is not a manifest', async () => {
    const http = httpTransport('/api', { fetch: async () => Response.json({ actions: 'nope' }) })
    await expect(http.manifest?.()).rejects.toThrow(/malformed/)
  })
})
