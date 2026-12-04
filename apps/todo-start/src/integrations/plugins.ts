import './principal'
import {
  createContextProvider,
  definePlugin,
  errors,
  resourceStore,
  type Action,
  type AnyPlugin,
  type Guard,
  type Service,
  validate,
} from '@praxem/core'
import { z } from 'zod'
import { exposure, integration } from './contract'
import {
  approvals,
  connectionTable,
  fingerprintOf,
  fakeGoogle,
  pendingConnections,
  type ConnectionTable,
  type FakeGoogle,
  type EventMirror,
  type MirroredEvent,
  type PendingConnection,
} from './services'

/** The OAuth return and the watchers, never a client. See `principal.ts`. */
export const hostOnly: Guard = ({ principal }) => principal.channel === 'host'

/** Something only a person may do — agreeing to an agent's call, above all. */
const personOnly: Guard = ({ invocation }) => invocation.surface === 'ui'

// ---------------------------------------------------------------------------
// google-calendar: connection-scoped, with a picker, a watcher and OAuth
// ---------------------------------------------------------------------------

export const CalendarSchema = z.object({ id: z.string(), name: z.string() })
export const EventSchema = z.object({ id: z.string(), account: z.string(), title: z.string() })
export type CalendarEvent = z.infer<typeof EventSchema>

function eventStore(mirror: EventMirror, orgId: string) {
  const mine = () => mirror.rows.filter((row) => row.orgId === orgId)
  const toEvent = ({ id, account, title }: MirroredEvent): CalendarEvent => ({ id, account, title })
  return resourceStore<typeof EventSchema, CalendarEvent, void, CalendarEvent>(
    'event',
    {
      get: async (id) => {
        const row = mine().find((event) => event.id === id)
        return row ? toEvent(row) : null
      },
      list: async () => mine().map(toEvent),
      create: async (data) => {
        if (mirror.faults > 0) {
          mirror.faults -= 1
          throw new Error('event mirror refused the write')
        }
        mirror.rows.push({ ...data, orgId })
        return data
      },
      update: async (id, patch) => {
        const row = mine().find((event) => event.id === id)
        if (!row) throw errors.notFound(`No event ${id}`)
        Object.assign(row, patch)
        return toEvent(row)
      },
      delete: async (id) => {
        const index = mirror.rows.findIndex((row) => row.orgId === orgId && row.id === id)
        if (index >= 0) mirror.rows.splice(index, 1)
      },
    },
    { serves: EventSchema },
  )
}

/**
 * The provider account this person connected. Read through the services the
 * plugin's server half already requires, so the app cannot omit them.
 */
const googleAccount = createContextProvider(({ principal }) => {
  const row = connectionTable().usable(principal.orgId, principal.userId ?? '', 'google-calendar')
  // The connection guard refuses before this runs; reaching here without one
  // is a guard that was not installed, which must not read as "no events".
  if (!row) throw errors.forbidden('google-calendar needs a connection')
  return { google: { account: row.account, api: fakeGoogle() } }
})

export const calendarPlugin = definePlugin({
  id: 'google-calendar',
  store:
    (services: { mirror: Service<EventMirror> }) =>
    ({ principal }) => ({
      events: eventStore(services.mirror(), principal.orgId),
    }),
  extensions: [
    integration(
      {
        name: 'Google Calendar',
        summary: 'Hearings and deadlines from your calendar.',
        vendor: 'google',
        access: { kind: 'connection', provider: 'google' },
      },
      {
        // Seraa's `PluginImplementation` for this plugin: the part that holds
        // a client secret and talks to Google, and so never leaves the server.
        server: (services: {
          google: Service<FakeGoogle>
          connections: Service<ConnectionTable>
        }) => ({
          connection: {
            start: ({ state }) => ({
              url: `https://accounts.google.test/o/oauth2/auth?state=${state}`,
            }),
            complete: async ({ code }) => ({ account: code.replace(/^code-for-/, '') }),
          },
          watcher: {
            pollEveryMinutes: 15,
            discover: async (account) => services.google().changedSince(account),
          },
        }),
      },
    ),
  ],
  resources: (resource) => ({
    calendar: resource({ schema: CalendarSchema, key: 'id' }),
    event: resource({
      schema: EventSchema,
      key: 'id',
      list: async (_input, ctx) => ({ items: await ctx.store.events.list() }),
    }),
  }),
  actions: (action) => ({
    listEvents: action({
      describe: 'Events on the connected calendar.',
      effect: 'read',
      output: z.array(EventSchema),
      returns: 'event',
      extensions: [
        exposure({
          ui: { presentation: 'inline' },
          agent: { description: 'Read upcoming events.' },
        }),
      ],
      execute: (_input, ctx) => ctx.store.events.list(),
    }),
    createEvent: action.with(googleAccount)({
      describe: 'Put an event on the connected calendar.',
      input: z.object({ title: z.string().min(1) }),
      output: EventSchema,
      returns: 'event',
      extensions: [
        exposure({
          ui: { presentation: 'form' },
          agent: { description: 'Create a calendar event.' },
          write: 'external',
        }),
      ],
      execute: async (input, ctx) => {
        // The intent's key, stable across retries of this call. Google keeps
        // the first event made under it, so a retry after our own write failed
        // finds that event instead of creating a second one.
        const created = ctx.google.api.createEvent(
          ctx.google.account,
          input.title,
          ctx.execution.idempotencyKey,
        )
        return ctx.store.events.create({ ...created, account: ctx.google.account })
      },
    }),
    // The resource picker. A person picks; a model is not offered it, because
    // it would have to invent provider ids it has never seen.
    calendars: action.with(googleAccount)({
      describe: 'Calendars on the connected account, a page at a time.',
      effect: 'read',
      input: z.object({ cursor: z.string().optional() }).optional(),
      output: z.object({ items: z.array(CalendarSchema), nextCursor: z.string().optional() }),
      returns: { items: 'calendar' },
      extensions: [exposure({ ui: { presentation: 'inline' } })],
      execute: (input, ctx) => ctx.google.api.calendars(ctx.google.account, input?.cursor),
    }),
    // What the watcher applies through, so a provider's change projects like
    // any other write. No exposure: nothing but the host reaches it.
    sync: action({
      input: z.object({ account: z.string(), items: z.array(z.string()) }),
      output: z.object({ applied: z.number() }),
      guards: [hostOnly],
      execute: async (input, ctx) => {
        const fresh = fakeGoogle()
          .events(input.account)
          .filter((event) => input.items.includes(event.id))
        for (const event of fresh) {
          const held = await ctx.store.events.get(event.id)
          if (held) await ctx.store.events.update(event.id, { title: event.title })
          else await ctx.store.events.create({ ...event, account: input.account })
        }
        return { applied: fresh.length }
      },
    }),
  }),
})

// ---------------------------------------------------------------------------
// knowledge: workspace-scoped, nothing to connect
// ---------------------------------------------------------------------------

export const knowledgePlugin = definePlugin({
  id: 'knowledge',
  extensions: [
    integration({
      name: 'Knowledge',
      summary: "Search the firm's own documents.",
      access: { kind: 'workspace' },
    }),
  ],
  actions: (action) => ({
    search: action({
      effect: 'read',
      input: z.object({ query: z.string() }),
      output: z.array(z.string()),
      extensions: [
        exposure({ ui: { presentation: 'inline' }, agent: { description: 'Search documents.' } }),
      ],
      execute: (input) => [`Results for ${input.query}`],
    }),
  }),
})

// A plugin taken off offer keeps working for those who connected it, and
// leaves the catalogue.
export const legacyCrmPlugin = definePlugin({
  id: 'legacy-crm',
  extensions: [
    integration({
      name: 'Legacy CRM',
      summary: 'Withdrawn.',
      access: { kind: 'workspace' },
      offered: false,
    }),
  ],
})

// ---------------------------------------------------------------------------
// integrations: the catalogue, connections and approvals around the providers
// ---------------------------------------------------------------------------

export const ConnectionSchema = z.object({
  id: z.string(),
  pluginId: z.string(),
  account: z.string(),
})
export type Connection = z.infer<typeof ConnectionSchema>

const CatalogueEntry = z.object({
  id: z.string(),
  name: z.string(),
  summary: z.string(),
  vendor: z.string().optional(),
  access: z.enum(['workspace', 'connection']),
  connected: z.boolean(),
})

function connectionStore(table: ConnectionTable, orgId: string, userId: string) {
  const mine = () => table.rows.filter((row) => row.orgId === orgId && row.userId === userId)
  const toConnection = ({ id, pluginId, account }: Connection): Connection => ({
    id,
    pluginId,
    account,
  })
  return resourceStore<typeof ConnectionSchema, Connection, void, Omit<Connection, 'id'>>(
    'connection',
    {
      get: async (id) => {
        const row = mine().find((connection) => connection.id === id)
        return row ? toConnection(row) : null
      },
      list: async () => mine().map(toConnection),
      create: async (data) => {
        const row = { ...data, id: `conn_${table.rows.length + 1}`, orgId, userId }
        table.rows.push(row)
        return toConnection(row)
      },
      update: async (id) => {
        throw errors.notFound(`Connections are replaced, not edited: ${id}`)
      },
      delete: async (id) => {
        const index = table.rows.findIndex(
          (row) => row.id === id && row.orgId === orgId && row.userId === userId,
        )
        if (index >= 0) table.rows.splice(index, 1)
      },
    },
    { serves: ConnectionSchema },
  )
}

/**
 * The plugin a person uses to see and manage the others. Built from the
 * provider plugins it lists, the way Seraa's registry is built from its
 * definitions, so the catalogue cannot list a plugin the app does not install.
 */
export function createIntegrationsPlugin(providers: readonly AnyPlugin[]) {
  const providerActions = providers.flatMap((plugin) =>
    Object.values(plugin.actions).filter(isAction),
  )
  const offered = providers.flatMap((plugin) => {
    const contract = integration.get(plugin)
    return contract && contract.offered !== false ? [{ plugin, contract }] : []
  })

  return definePlugin({
    id: 'integrations',
    store:
      (services: { connections: Service<ConnectionTable> }) =>
      ({ principal }) => ({
        connections: connectionStore(
          services.connections(),
          principal.orgId,
          principal.userId ?? '',
        ),
      }),
    resources: (resource) => ({
      connection: resource({ schema: ConnectionSchema, key: 'id' }),
    }),
    actions: (action) => ({
      catalogue: action({
        describe: 'Every integration on offer, and whether you have connected it.',
        effect: 'read',
        output: z.array(CatalogueEntry),
        execute: async (_input, ctx) => {
          const connected = new Set(
            (await ctx.store.connections.list()).map((connection) => connection.pluginId),
          )
          return offered.map(({ plugin, contract }) => ({
            id: plugin.id,
            name: contract.name,
            summary: contract.summary,
            ...(contract.vendor ? { vendor: contract.vendor } : {}),
            access: contract.access.kind,
            connected: contract.access.kind === 'workspace' || connected.has(plugin.id),
          }))
        },
      }),
      connections: action({
        effect: 'read',
        output: z.array(ConnectionSchema),
        returns: 'connection',
        execute: (_input, ctx) => ctx.store.connections.list(),
      }),
      // The OAuth return lands here, through the host, once the provider has
      // agreed. A client cannot call it: it would be recording a consent that
      // never happened.
      record: action({
        input: z.object({ state: z.string(), account: z.string() }),
        output: ConnectionSchema,
        returns: 'connection',
        guards: [hostOnly],
        execute: async (input, ctx) => {
          const pending = pendingConnections().get(input.state)
          if (!pending || !sameCaller(pending, ctx.principal) || pending.expiresAt <= Date.now()) {
            throw errors.forbidden('That connection was not started by this person.')
          }
          pendingConnections().delete(input.state)
          return ctx.store.connections.create({
            pluginId: pending.pluginId,
            account: input.account,
          })
        },
      }),
      // A person's to sever, not a model's.
      disconnect: action({
        input: z.object({ id: z.string() }),
        guards: [personOnly],
        output: z.object({ id: z.string() }),
        execute: async (input, ctx) => {
          await ctx.store.connections.delete(input.id)
          return input
        },
      }),
      approve: action({
        describe: 'Agree to one call an agent proposed, with its arguments, so it may run once.',
        input: z.object({ callId: z.string(), actionId: z.string(), input: z.unknown() }),
        output: z.object({ approved: z.literal(true) }),
        guards: [personOnly],
        execute: async (input, ctx) => {
          if (!ctx.principal.userId) throw errors.unauthorized('Sign in to approve')
          const target = providerActions.find((action) => action.id === input.actionId)
          if (!target) throw errors.notFound(`No integration action ${input.actionId}`)
          // Validated here as the call itself will validate it, so what is
          // fingerprinted is what the action would receive — defaults applied,
          // unknown keys gone — and not the spelling the agent happened to use.
          const parsed = target.input ? await validate(target.input, input.input) : undefined
          approvals().grant({
            callId: input.callId,
            actionId: input.actionId,
            orgId: ctx.principal.orgId,
            userId: ctx.principal.userId,
            fingerprint: fingerprintOf(parsed),
          })
          return { approved: true }
        },
      }),
    }),
  })
}

function isAction(value: unknown): value is Action {
  return typeof value === 'object' && value !== null && 'kind' in value && value.kind === 'action'
}

function sameCaller(pending: PendingConnection, principal: { orgId: string; userId?: string }) {
  return pending.orgId === principal.orgId && pending.userId === principal.userId
}

export const providerPlugins = [calendarPlugin, knowledgePlugin, legacyCrmPlugin]
export const integrationsPlugin = createIntegrationsPlugin(providerPlugins)
