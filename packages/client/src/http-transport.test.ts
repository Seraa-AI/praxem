import { describe, expect, it } from 'vitest'
import { ActionCallError, httpTransport } from './transport'
import type { TokenSupplier } from './index'

/** A fetch that records what each request carried and answers success. */
function recordingFetch() {
  const sent: RequestInit[] = []
  const fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    sent.push(init ?? {})
    return Response.json(
      String(url).endsWith('/actions') ? { actions: [] } : { data: null, items: [] },
    )
  }
  const headerOf = (index: number, name: string) =>
    new Headers(sent[index]?.headers).get(name) ?? undefined
  return { fetch, sent, headerOf }
}

describe('httpTransport signing', () => {
  it('sends the token on every kind of request, asked again each time', async () => {
    const { fetch, headerOf } = recordingFetch()
    let issued = 0
    const token: TokenSupplier = () => `t${++issued}`
    const http = httpTransport('/api', { fetch, token })

    await http.call('notes.create', { title: 'a' })
    await http.manifest?.()
    await http.discover('note', 'list', {})

    // A refreshed token is the one the next request carries.
    expect([0, 1, 2].map((i) => headerOf(i, 'authorization'))).toEqual([
      'Bearer t1',
      'Bearer t2',
      'Bearer t3',
    ])
  })

  it('sends no credential for a guest, and lets a header the caller names win', async () => {
    const { fetch, headerOf } = recordingFetch()
    const guest = httpTransport('/api', { fetch, token: async () => undefined })
    await guest.call('notes.list', undefined)
    expect(headerOf(0, 'authorization')).toBeUndefined()

    // Named as it usually is, capitalised: it replaces the bearer header, not joins it.
    const named = httpTransport('/api', {
      fetch,
      token: () => 'from-token',
      headers: { Authorization: 'Basic named' },
    })
    await named.call('notes.list', undefined)
    expect(headerOf(1, 'authorization')).toBe('Basic named')
  })

  it('sends credentials only when asked, leaving fetch’s default and a wrapper’s alone', async () => {
    const { fetch, sent } = recordingFetch()

    await httpTransport('/api', { fetch }).call('notes.list', undefined)
    await httpTransport('/api', { fetch, credentials: 'include' }).manifest?.()
    await httpTransport('/api', { fetch, credentials: 'omit' }).discover('note', 'list', {})

    // Unset is not sent, so a fetch of your own that sets credentials keeps its own.
    expect(sent.map((init) => init.credentials)).toEqual([undefined, 'include', 'omit'])
  })

  it('fails as unauthorized, sending nothing, when the token supplier throws', async () => {
    const { fetch, sent } = recordingFetch()
    const http = httpTransport('/api', {
      fetch,
      token: () => {
        throw new Error('session expired')
      },
    })

    const failure = await http.call('notes.list', undefined).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ActionCallError)
    expect(failure).toMatchObject({ code: 'unauthorized' })
    expect(sent).toEqual([])
  })

  it('keeps every header for a fetch of your own that spreads init.headers to add one', async () => {
    const { fetch, headerOf } = recordingFetch()
    const wrapped = (url: RequestInfo | URL, init?: RequestInit) =>
      fetch(url, { ...init, headers: { ...init?.headers, 'x-tenant': 't1' } })
    const http = httpTransport('/api', { fetch: wrapped, token: () => 't' })

    await http.call('notes.create', { title: 'a' }, { requestKey: 'k1' })

    expect(
      ['content-type', 'idempotency-key', 'authorization', 'x-tenant'].map((h) => headerOf(0, h)),
    ).toEqual(['application/json', 'k1', 'Bearer t', 't1'])
  })
})
