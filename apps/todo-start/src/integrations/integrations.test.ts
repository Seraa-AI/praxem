import { afterEach, describe, expect, it } from 'vitest'
import { createClient, httpTransport } from '@praxem/client'
import type { CollectionHandle, RealtimeStatus, RealtimeTransport } from '@praxem/client'
import { createPraxem, createSession, defineApp, memoryStorage, silentSink } from '@praxem/core'
import type { Praxem, Principal, Session, Storage } from '@praxem/core'
import type { ServerFrame } from '@praxem/protocol'
import { completeConnection, integrationRoute, integrationsHosts, startConnection } from './host'
import { calendarPlugin, integrationsPlugin, knowledgePlugin, legacyCrmPlugin } from './plugins'
import type { Connection } from './plugins'
import { approvals, connectionTable, eventMirror, fakeGoogle, pendingConnections } from './services'

/**
 * Seraa's nine integration scenarios, run against the real runtime and the real
 * client: HTTP through the app's own handler, realtime through a socket session
 * in this process. Nothing here is mocked on Praxem's side of the boundary.
 */

const alice: Principal = { orgId: 'org_a', userId: 'alice' }
const bob: Principal = { orgId: 'org_a', userId: 'bob' }

const app = defineApp({
  plugins: [integrationsPlugin, calendarPlugin, knowledgePlugin, legacyCrmPlugin],
  services: {
    connections: connectionTable,
    google: fakeGoogle,
    mirror: eventMirror,
    pending: pendingConnections,
    approvals,
  },
})

const open: Praxem[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((praxem) => praxem.close()))
})

async function harness(options: { role?: 'start' | 'work'; storage?: Storage } = {}) {
  const polls: Array<{ run: () => Promise<void>; ms: number }> = []
  let current = alice
  const praxem = createPraxem({
    app,
    log: silentSink,
    singleton: false,
    // Two harnesses given one storage share a backplane and an idempotency
    // store, as two workers on one Redis do.
    storage: options.storage ?? memoryStorage(),
    principal: () => current,
    extensionHosts: integrationsHosts({
      plugins: app.plugins,
      every: (run, ms) => void polls.push({ run, ms }),
    }),
  })
  open.push(praxem)

  if (options.role === 'work') {
    void praxem.work({ signals: [], signal: new AbortController().signal })
    await until(() => praxem.running)
  } else {
    await praxem.start()
  }

  let held: Promise<void> = Promise.resolve()
  const realtime = inProcessRealtime(praxem, () => current)
  const client = createClient<typeof app>({
    http: httpTransport('http://test/api', {
      // The server answers at once; delivery waits while responses are held,
      // which is a response in flight across whatever the test does next.
      fetch: async (input, init) => {
        const response = await praxem.handler(new Request(input, init))
        await held
        return response
      },
    }),
    realtime,
  })
  client.connect()

  return {
    praxem,
    runtime: praxem.runtime,
    client,
    realtime,
    polls,
    as: (principal: Principal) => void (current = principal),
    /** Holds every HTTP response until the returned function is called. */
    holdResponses: () => {
      let release = () => {}
      held = new Promise<void>((resolve) => (release = resolve))
      return () => {
        release()
        held = Promise.resolve()
      }
    },
    /** The whole OAuth round trip, from the browser that began it. */
    connect: async (principal: Principal, account: string) => {
      const { url, nonce } = startConnection(praxem.runtime, principal, 'google-calendar')
      const state = new URL(url).searchParams.get('state') ?? ''
      await completeConnection(praxem.runtime, {
        state,
        code: `code-for-${account}`,
        nonce,
        principal,
      })
    },
  }
}

describe('Seraa integrations on Praxem', () => {
  it('catalogue: lists what is on offer, built from the plugins themselves', async () => {
    const { runtime, connect } = await harness()

    const catalogue = async () =>
      (await runtime.invoke('integrations.catalogue', undefined, { principal: alice })).output

    expect(await catalogue()).toEqual([
      {
        id: 'google-calendar',
        name: 'Google Calendar',
        summary: 'Hearings and deadlines from your calendar.',
        vendor: 'google',
        access: 'connection',
        connected: false,
      },
      {
        id: 'knowledge',
        name: 'Knowledge',
        summary: "Search the firm's own documents.",
        access: 'workspace',
        connected: true,
      },
    ])
    // The withdrawn plugin is gone from the catalogue and nowhere else.
    expect(runtime.app.actions['integrations.catalogue']).toBeDefined()
    expect(JSON.stringify(await catalogue())).not.toContain('legacy-crm')

    await connect(alice, 'alice@firm.test')
    expect(await catalogue()).toContainEqual(
      expect.objectContaining({ id: 'google-calendar', connected: true }),
    )
    // The server half — the OAuth endpoint, the watcher — never reaches it.
    expect(JSON.stringify(await catalogue())).not.toContain('oauth2')
  })

  it('connection gating: a connection-scoped plugin is closed until you connect it', async () => {
    const { runtime, connect } = await harness()

    expect(await runtime.can(alice, 'google-calendar.listEvents')).toBe(false)
    await expect(
      runtime.invoke('google-calendar.listEvents', undefined, { principal: alice }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    // Discovery reads come from the same account, so they are closed too.
    await expect(runtime.list('event', {}, { principal: alice })).rejects.toMatchObject({
      code: 'forbidden',
    })
    // A workspace plugin has nothing to connect.
    expect(await runtime.can(alice, 'knowledge.search')).toBe(true)

    await connect(alice, 'alice@firm.test')
    expect(await runtime.can(alice, 'google-calendar.listEvents')).toBe(true)
    await expect(
      runtime.invoke('google-calendar.listEvents', undefined, { principal: alice }),
    ).resolves.toMatchObject({ output: [] })

    // A connection is a person's, not the firm's.
    expect(await runtime.can(bob, 'google-calendar.listEvents')).toBe(false)
  })

  it('one door: UI and agent reach the same action, and an agent write waits for a person', async () => {
    const { runtime, client, connect } = await harness()
    await connect(alice, 'alice@firm.test')
    const create = { title: 'Hearing, Milimani' }
    const asAgent = (callId: string, principal = alice) =>
      runtime.invoke('google-calendar.createEvent', create, {
        principal,
        surface: 'agent',
        trace: { callId },
      })

    // A person pressing the button has already agreed.
    await expect(client.actions['google-calendar.createEvent'](create)).resolves.toMatchObject({
      title: 'Hearing, Milimani',
    })

    // The same action from a model, with nobody having agreed.
    await expect(asAgent('call_1')).rejects.toMatchObject({
      code: 'forbidden',
      message: 'google-calendar.createEvent needs confirming before it runs',
    })

    // Someone else's agreement is not this person's.
    await runtime.invoke(
      'integrations.approve',
      { callId: 'call_1', actionId: 'google-calendar.createEvent', input: create },
      { principal: bob },
    )
    await expect(asAgent('call_1')).rejects.toMatchObject({ code: 'forbidden' })

    // Alice agrees, from the UI, to that one call. It runs once.
    await client.actions['integrations.approve']({
      callId: 'call_2',
      actionId: 'google-calendar.createEvent',
      input: create,
    })
    await expect(asAgent('call_2')).resolves.toMatchObject({ output: { title: create.title } })
    await expect(asAgent('call_2')).rejects.toMatchObject({ code: 'forbidden' })

    // An agent cannot approve its own call.
    await expect(
      runtime.invoke(
        'integrations.approve',
        { callId: 'call_3', actionId: 'google-calendar.createEvent', input: create },
        { principal: alice, surface: 'agent' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // A surface reaches only what it was offered: the picker is a person's,
    // and `sync` is nobody's but the host's. Server-only, so a client is told
    // it doesn't exist rather than that it may not call it.
    await expect(
      runtime.invoke('google-calendar.calendars', undefined, {
        principal: alice,
        surface: 'agent',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    // A client's types leave server-only actions out; the call stays to prove
    // the server refuses it too.
    await expect(
      // @ts-expect-error not offered to a client
      client.actions['google-calendar.sync']({ account: 'alice@firm.test', items: [] }),
    ).rejects.toMatchObject({ code: 'not_found' })
  })

  it('agent discovery: a model is offered only what it may call, as this person', async () => {
    const { runtime, connect } = await harness()
    const offered = async (principal: Principal) =>
      (await runtime.tools({ principal }))
        .map((tool) => tool.id)
        .filter((id) => id.startsWith('google-calendar.') || id.startsWith('knowledge.'))

    expect(await offered(alice)).toEqual(['knowledge.search'])

    await connect(alice, 'alice@firm.test')
    // The picker and `sync` stay out: one is a person's, the other the host's.
    expect(await offered(alice)).toEqual([
      'google-calendar.listEvents',
      'google-calendar.createEvent',
      'knowledge.search',
    ])
    expect(await offered(bob)).toEqual(['knowledge.search'])

    // Managing connections is a person's: a model may read them, not sever one.
    const tools = (await runtime.tools({ principal: alice })).map((tool) => tool.id)
    expect(tools).toContain('integrations.connections')
    expect(tools).not.toContain('integrations.disconnect')
    expect(tools).not.toContain('integrations.approve')

    // The catalogue entry and the tool list agree on what exists.
    const projection = await runtime.projectExtensions(alice, { surface: 'agent' })
    expect(Object.keys(projection.actions)).toEqual([
      'google-calendar.listEvents',
      'google-calendar.createEvent',
      'knowledge.search',
    ])
  })

  it('resource picker: pages through the connected account, appending each page', async () => {
    const { client, connect } = await harness()
    await connect(alice, 'alice@firm.test')

    const calendars = client.collection<{ id: string; name: string }>('google.calendars', {
      action: 'google-calendar.calendars',
      paginated: true,
    })
    await calendars.refetch()
    expect(calendars.get()?.map((calendar) => calendar.name)).toEqual(['Work', 'Court dates'])
    expect(calendars.hasMore()).toBe(true)

    await calendars.fetchMore()
    await calendars.fetchMore()
    expect(calendars.get()?.map((calendar) => calendar.name)).toEqual([
      'Work',
      'Court dates',
      'Filing deadlines',
      'Clients',
      'Personal',
    ])
    expect(calendars.hasMore()).toBe(false)
  })

  it('OAuth return: every open list refreshes without anyone asking', async () => {
    const { client, connect, runtime } = await harness()
    const connections = watch(connectionsOf(client))
    await until(() => connections.current()?.length === 0)

    await connect(alice, 'alice@firm.test')

    // The return route wrote through an action, so the change projected to
    // the socket and the list read again on its own.
    await until(() => connections.current()?.length === 1)
    expect(connections.current()).toEqual([
      { id: expect.any(String), pluginId: 'google-calendar', account: 'alice@firm.test' },
    ])
    expect(await runtime.can(alice, 'google-calendar.listEvents')).toBe(true)
  })

  it('watchers: run where work is consumed, and apply through the plugin so changes project', async () => {
    // A web process registers no poll.
    const web = await harness()
    expect(web.polls).toEqual([])
    await web.praxem.close()

    const { client, connect, polls } = await harness({ role: 'work' })
    expect(polls.map((poll) => poll.ms)).toEqual([15 * 60_000])
    await connect(alice, 'alice@firm.test')

    const events = watch(
      client.collection<{ id: string; title: string }>('event.list', {
        action: 'google-calendar.listEvents',
      }),
    )
    await until(() => events.current()?.length === 0)

    // Something changed at Google, the way a webhook or a poll would find it.
    fakeGoogle().addEvent('alice@firm.test', { id: 'evt_g1', title: 'Mention, High Court' })
    await polls[0]?.run()

    await until(() => events.current()?.length === 1)
    expect(events.current()).toEqual([
      { id: 'evt_g1', account: 'alice@firm.test', title: 'Mention, High Court' },
    ])
    // Applied, so the provider's cursor moved past it.
    expect(fakeGoogle().changedSince('alice@firm.test').items).toEqual([])
  })

  it('org switch: nothing from the previous organization survives a reset', async () => {
    const { client, connect, as } = await harness()
    await connect(alice, 'alice@firm.test')
    const connections = watch(connectionsOf(client))
    await until(() => connections.current()?.length === 1)
    const [held] = connections.current() ?? []

    // Same person, another firm.
    as({ orgId: 'org_b', userId: 'alice' })
    client.reset()

    await until(() => connections.current()?.length === 0)
    expect(client.cache.getEntity({ type: 'connection', id: held?.id ?? '' })).toBeUndefined()
  })

  it('reconnect: what was published while the socket was down is read again', async () => {
    const { client, connect, realtime } = await harness()
    const connections = watch(connectionsOf(client))
    await until(() => connections.current()?.length === 0)

    realtime.drop()
    await connect(alice, 'alice@firm.test')
    // The projection went out to a socket that was not there.
    await settle()
    expect(connections.current()).toEqual([])

    realtime.connect()
    await until(() => connections.current()?.length === 1)
  })
})

describe('what has to hold under pressure', () => {
  const createEvent = 'google-calendar.createEvent'

  it('approval integrity: a person approves these arguments, not just this action', async () => {
    const { runtime, client, connect } = await harness()
    await connect(alice, 'alice@firm.test')
    const asAgent = (title: string) =>
      runtime.invoke(
        createEvent,
        { title },
        {
          principal: alice,
          surface: 'agent',
          trace: { callId: 'call_args' },
        },
      )

    // What the person saw, spelled with a key the schema drops.
    await client.actions['integrations.approve']({
      callId: 'call_args',
      actionId: createEvent,
      input: { title: 'Mention, 10am', note: 'ignored' },
    })

    // The approved call id with different arguments is a different call.
    await expect(asAgent('Withdraw the appeal')).rejects.toMatchObject({ code: 'forbidden' })
    // The arguments the person saw run, however the agent spelled them.
    await expect(asAgent('Mention, 10am')).resolves.toMatchObject({
      output: { title: 'Mention, 10am' },
    })
  })

  it('concurrent execution: two calls racing for one approval, one runs', async () => {
    const { runtime, client, connect } = await harness()
    await connect(alice, 'alice@firm.test')
    const input = { title: 'File submissions' }
    await client.actions['integrations.approve']({
      callId: 'call_race',
      actionId: createEvent,
      input,
    })

    const call = () =>
      runtime.invoke(createEvent, input, {
        principal: alice,
        surface: 'agent',
        trace: { callId: 'call_race' },
      })
    const outcomes = await Promise.allSettled([call(), call(), call()])

    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1)
    expect(fakeGoogle().events('alice@firm.test')).toHaveLength(1)
  })

  it('connection revocation: a tool list fetched before is refused after', async () => {
    const { runtime, client, connect } = await harness()
    await connect(alice, 'alice@firm.test')
    const before = await runtime.tools({ principal: alice })
    const listEvents = before.find((tool) => tool.id === 'google-calendar.listEvents')
    expect(listEvents).toBeDefined()

    const [connection] = (
      await runtime.invoke<Connection[]>('integrations.connections', undefined, {
        principal: alice,
      })
    ).output
    await client.actions['integrations.disconnect']({ id: connection?.id ?? '' })

    // The descriptor still exists in the model's hands; calling it goes back
    // through the guards, which now refuse.
    await expect(listEvents?.call(undefined)).rejects.toMatchObject({ code: 'forbidden' })
    const after = (await runtime.tools({ principal: alice })).map((tool) => tool.id)
    expect(after).not.toContain('google-calendar.listEvents')
  })

  it('distributed workers: two workers reading one batch apply it once', async () => {
    const storage = memoryStorage()
    const one = await harness({ role: 'work', storage })
    const two = await harness({ role: 'work', storage })
    await one.connect(alice, 'alice@firm.test')

    fakeGoogle().addEvent('alice@firm.test', { id: 'evt_dup', title: 'Ruling' })
    // Both read before either has committed — the window the cursor alone cannot close.
    await Promise.all([one.polls[0]?.run(), two.polls[0]?.run()])

    expect(eventMirror().rows.filter((row) => row.id === 'evt_dup')).toHaveLength(1)

    // A later change to the same item is a new batch, and is applied.
    fakeGoogle().addEvent('alice@firm.test', { id: 'evt_dup', title: 'Ruling, amended' })
    await one.polls[0]?.run()
    expect(eventMirror().rows.find((row) => row.id === 'evt_dup')?.title).toBe('Ruling, amended')
  })

  it('OAuth: state is single-use, expires, and is bound to the browser and person that began it', async () => {
    const { runtime } = await harness()
    const begin = () => {
      const { url, nonce } = startConnection(runtime, alice, 'google-calendar')
      return { state: new URL(url).searchParams.get('state') ?? '', nonce }
    }
    const finish = (state: string, nonce: string | undefined, principal = alice) =>
      completeConnection(runtime, { state, code: 'code-for-alice@firm.test', nonce, principal })
    const connections = async () =>
      (await runtime.invoke('integrations.connections', undefined, { principal: alice })).output

    // A browser that did not begin it: no cookie, or another one.
    const first = begin()
    await expect(finish(first.state, undefined)).rejects.toMatchObject({ code: 'forbidden' })
    await expect(finish(first.state, 'someone-elses')).rejects.toMatchObject({ code: 'forbidden' })
    // The right cookie, but signed in as somebody else.
    await expect(finish(first.state, first.nonce, bob)).rejects.toMatchObject({ code: 'forbidden' })
    expect(await connections()).toEqual([])

    // The browser that began it finishes it, once.
    await finish(first.state, first.nonce)
    await expect(finish(first.state, first.nonce)).rejects.toMatchObject({ code: 'forbidden' })
    expect(await connections()).toHaveLength(1)

    // A consent screen left open too long.
    const stale = begin()
    const pending = pendingConnections().get(stale.state)
    if (pending) pending.expiresAt = Date.now() - 1
    await expect(finish(stale.state, stale.nonce)).rejects.toMatchObject({ code: 'forbidden' })
    expect(pendingConnections().has(stale.state)).toBe(false)
    expect(await connections()).toHaveLength(1)
  })

  it('OAuth routes: the nonce travels as a cookie, and the callback needs it', async () => {
    const { runtime } = await harness()
    const get = (path: string, cookie?: string) =>
      integrationRoute(
        runtime,
        new Request(`http://test/api${path}`, cookie ? { headers: { cookie } } : {}),
        alice,
      )

    const started = await get('/integrations/google-calendar/connect')
    const consent = new URL(started?.headers.get('location') ?? '')
    const setCookie = started?.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/^praxem_oauth_nonce=[^;]+; .*HttpOnly.*SameSite=Lax/)
    const state = consent.searchParams.get('state') ?? ''
    const callback = `/integrations/callback?state=${state}&code=code-for-alice@firm.test`

    await expect(get(callback)).rejects.toMatchObject({ code: 'forbidden' })
    const done = await get(callback, setCookie.split(';')[0])
    expect(done?.status).toBe(302)
    expect(done?.headers.get('set-cookie')).toContain('Max-Age=0')
  })

  it('organization isolation: a response that left before a reset is not applied after', async () => {
    const { client, connect, as, holdResponses } = await harness()
    await connect(alice, 'alice@firm.test')
    const connections = connectionsOf(client)

    // Two requests leave as org A, and are still in flight at the switch.
    const release = holdResponses()
    const read = connections.refetch()
    const call = client.actions['integrations.connections'](undefined)
    await settle()
    as({ orgId: 'org_b', userId: 'alice' })
    client.reset()
    release()
    await Promise.allSettled([read, call])

    // Neither org A answer reached the cache the org B screen reads from.
    expect(connections.get()).toBeUndefined()
    const [held] = connectionTable().rows
    expect(client.cache.getEntity({ type: 'connection', id: held?.id ?? '' })).toBeUndefined()
    expect(await connections.refetch()).toEqual([])
  })

  it('error recovery: the provider accepted it and our write failed — a retry does not duplicate it', async () => {
    const { runtime, connect, polls } = await harness({ role: 'work' })
    await connect(alice, 'alice@firm.test')
    const create = (requestKey: string) =>
      runtime.invoke(createEvent, { title: 'Directions hearing' }, { principal: alice, requestKey })

    eventMirror().faults = 1
    await expect(create('intent_1')).rejects.toMatchObject({ code: 'action_failed' })
    expect(fakeGoogle().events('alice@firm.test')).toHaveLength(1)
    expect(eventMirror().rows).toHaveLength(0)

    // The same intent again: Google returns the event it already made.
    await create('intent_1')
    expect(fakeGoogle().events('alice@firm.test')).toHaveLength(1)
    expect(eventMirror().rows).toHaveLength(1)

    // Nobody retries: the watcher finds our own create in the feed and repairs the copy.
    eventMirror().faults = 1
    await expect(create('intent_2')).rejects.toMatchObject({ code: 'action_failed' })
    expect(eventMirror().rows).toHaveLength(1)
    await polls[0]?.run()
    expect(eventMirror().rows).toHaveLength(2)
  })
})

// ---------------------------------------------------------------------------

function connectionsOf(client: ReturnType<typeof createClient<typeof app>>) {
  return client.collection<Connection>('connection.list', { action: 'integrations.connections' })
}

/**
 * What a mounted view does with a collection, as `useCollection` does: read when
 * there is nothing, read again when it goes stale.
 */
function watch<T>(handle: CollectionHandle<T>) {
  let latest: T[] | undefined
  handle.subscribe((value, stale) => {
    latest = value
    if (value === undefined || stale) void handle.refetch().catch(() => undefined)
  })
  return { current: () => latest }
}

/** Waits for a condition the event loop will make true, failing rather than hanging. */
async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for a condition')
    await settle()
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 1))
}

/**
 * A socket, without the socket: a `Session` in this process, opened as whoever
 * is signed in when it connects — which is what makes `reset()`'s reconnect
 * speak for the new principal.
 */
function inProcessRealtime(praxem: Praxem, principal: () => Principal) {
  const frameHandlers = new Set<(frame: ServerFrame) => void>()
  const statusHandlers = new Set<(status: RealtimeStatus) => void>()
  let session: Session | undefined
  let status: RealtimeStatus = 'idle'

  const setStatus = (next: RealtimeStatus) => {
    status = next
    for (const handler of statusHandlers) handler(next)
  }
  const openSession = () => {
    const mine: Session = createSession({
      runtime: praxem.runtime,
      threads: praxem.threads,
      principal: principal(),
      // A frame from a session this transport has since replaced is not delivered.
      send: (frame) => {
        if (session === mine) for (const handler of frameHandlers) handler(frame)
      },
    })
    session = mine
    setStatus('open')
  }
  const closeSession = () => {
    session?.close()
    session = undefined
  }

  const transport: RealtimeTransport & { drop(): void } = {
    get status() {
      return status
    },
    send: (frame) => void session?.handle(frame),
    onFrame: (handler) => {
      frameHandlers.add(handler)
      return () => void frameHandlers.delete(handler)
    },
    onStatus: (handler) => {
      statusHandlers.add(handler)
      return () => void statusHandlers.delete(handler)
    },
    connect: () => {
      if (session) return
      setStatus('connecting')
      openSession()
    },
    reconnect: () => {
      closeSession()
      setStatus('connecting')
      openSession()
    },
    close: () => {
      closeSession()
      setStatus('closed')
    },
    /** The network went away. */
    drop: () => {
      closeSession()
      setStatus('closed')
    },
  }
  return transport
}
