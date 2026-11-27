import { afterEach, describe, expect, it } from 'vitest'
import { createClient, httpTransport } from '@noda/client'
import type { CollectionHandle, RealtimeStatus, RealtimeTransport } from '@noda/client'
import { createNoda, createSession, defineApp, silentSink } from '@noda/core'
import type { Noda, Principal, Session } from '@noda/core'
import type { ServerFrame } from '@noda/protocol'
import { completeConnection, integrationsHosts, startConnection } from './host'
import { calendarPlugin, integrationsPlugin, knowledgePlugin, legacyCrmPlugin } from './plugins'
import type { Connection } from './plugins'
import { approvals, connectionTable, eventMirror, fakeGoogle, pendingConnections } from './services'

/**
 * Seraa's nine integration scenarios, run against the real runtime and the real
 * client: HTTP through the app's own handler, realtime through a socket session
 * in this process. Nothing here is mocked on Noda's side of the boundary.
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

const open: Noda[] = []
afterEach(async () => {
  await Promise.all(open.splice(0).map((noda) => noda.close()))
})

async function harness(options: { role?: 'start' | 'work' } = {}) {
  const polls: Array<{ run: () => Promise<void>; ms: number }> = []
  let current = alice
  const noda = createNoda({
    app,
    log: silentSink,
    singleton: false,
    principal: () => current,
    extensionHosts: integrationsHosts({
      plugins: app.plugins,
      every: (run, ms) => void polls.push({ run, ms }),
    }),
  })
  open.push(noda)

  if (options.role === 'work') {
    void noda.work({ signals: [], signal: new AbortController().signal })
    await until(() => noda.running)
  } else {
    await noda.start()
  }

  const realtime = inProcessRealtime(noda, () => current)
  const client = createClient<typeof app>({
    http: httpTransport('http://test/api', {
      fetch: (input, init) => noda.handler(new Request(input, init)),
    }),
    realtime,
  })
  client.connect()

  return {
    noda,
    runtime: noda.runtime,
    client,
    realtime,
    polls,
    as: (principal: Principal) => void (current = principal),
    /** The whole OAuth round trip, through the host routes. */
    connect: async (principal: Principal, account: string) => {
      const { url } = startConnection(noda.runtime, principal, 'google-calendar')
      const state = new URL(url).searchParams.get('state') ?? ''
      await completeConnection(noda.runtime, { state, code: `code-for-${account}` })
    },
  }
}

describe('Seraa integrations on Noda', () => {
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
      { callId: 'call_1', actionId: 'google-calendar.createEvent' },
      { principal: bob },
    )
    await expect(asAgent('call_1')).rejects.toMatchObject({ code: 'forbidden' })

    // Alice agrees, from the UI, to that one call. It runs once.
    await client.actions['integrations.approve']({
      callId: 'call_2',
      actionId: 'google-calendar.createEvent',
    })
    await expect(asAgent('call_2')).resolves.toMatchObject({ output: { title: create.title } })
    await expect(asAgent('call_2')).rejects.toMatchObject({ code: 'forbidden' })

    // An agent cannot approve its own call.
    await expect(
      runtime.invoke(
        'integrations.approve',
        { callId: 'call_3', actionId: 'google-calendar.createEvent' },
        { principal: alice, surface: 'agent' },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' })

    // A surface reaches only what it was offered: the picker is a person's,
    // and `sync` is nobody's but the host's.
    await expect(
      runtime.invoke('google-calendar.calendars', undefined, {
        principal: alice,
        surface: 'agent',
      }),
    ).rejects.toMatchObject({ code: 'forbidden' })
    await expect(
      client.actions['google-calendar.sync']({ account: 'alice@firm.test', items: [] }),
    ).rejects.toMatchObject({ code: 'forbidden' })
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
    await web.noda.close()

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
function inProcessRealtime(noda: Noda, principal: () => Principal) {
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
      runtime: noda.runtime,
      threads: noda.threads,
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
