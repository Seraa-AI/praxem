import { definePlugin, errors, resourceStore, threadContext } from '@praxem/core'
import { z } from 'zod'
import { incidentParts } from '../domain/parts'
import { IncidentSchema, SeveritySchema, ViewerSchema } from '../domain/schema'
import { incidentTable, type DeskDb } from './db'
import { signedIn, viewerOf } from './directory'
import { investigate } from './investigator'

/**
 * Incidents, and the conversation about each one.
 *
 * Every action here works without the investigator. A person can open an
 * incident, propose a plan, request and decide the approval from the
 * workspace alone; the conversation is another way in, not the only one.
 */
export function createIncidentsPlugin({ db }: { db: DeskDb }) {
  return definePlugin({
    id: 'incidents',
    guards: [signedIn],
    parts: incidentParts,

    store:
      () =>
      ({ principal }) => ({
        incidents: resourceStore('incident', incidentTable(db, principal.orgId), {
          serves: IncidentSchema,
        }),
      }),

    resources: (resource) => ({
      incident: resource({
        schema: IncidentSchema,
        describe: 'Something is wrong in production and people are working on it.',
        resolve: async (ids, ctx) => {
          const found = await Promise.all(ids.map((id) => ctx.store.incidents.get(id)))
          return found.filter((incident) => incident !== null)
        },
        collections: { owns: (name) => name === 'incident.list' },
      }),
    }),

    actions: (action) => ({
      /**
       * Who is asking, safe to show. The host resolved the principal; this only
       * describes it, so the interface never has to parse a cookie or guess.
       */
      whoami: action({
        effect: 'read',
        output: ViewerSchema,
        execute: (_input, ctx) => {
          const viewer = viewerOf(ctx.principal)
          if (!viewer) throw errors.unauthorized('Not signed in.')
          return viewer
        },
      }),

      list: action({
        describe: 'List incidents, newest first.',
        effect: 'read',
        output: z.array(IncidentSchema),
        returns: 'incident',
        execute: async (_input, ctx) => (await ctx.store.incidents.list()).reverse(),
      }),

      open: action({
        describe: 'Open an incident.',
        input: z.object({ title: z.string().min(3).max(200), severity: SeveritySchema }),
        output: z.object({ incident: IncidentSchema }),
        returns: { incident: 'incident' },
        execute: async (input, ctx) => ({
          incident: await ctx.store.incidents.create({
            ...input,
            openedBy: ctx.principal.userId ?? 'unknown',
          }),
        }),
      }),

      resolve: action({
        describe: 'Mark an incident resolved.',
        input: z.object({ incidentId: z.string() }),
        output: z.object({ incident: IncidentSchema }),
        returns: { incident: 'incident' },
        execute: async ({ incidentId }, ctx) => ({
          incident: await ctx.store.incidents.update(incidentId, { status: 'resolved' }),
        }),
      }),

      investigate: action.with(threadContext(incidentParts))({
        describe: 'Answer a message in an incident thread.',
        input: z.object({ text: z.string() }),
        output: z.object({ answered: z.literal(true) }),
        execute: async ({ text }, ctx) => {
          const incidents = await ctx.store.incidents.list()
          const incident = incidents.find((row) => row.threadId === ctx.trace.threadId)
          if (!incident) throw errors.notFound('This thread belongs to no incident.')
          await investigate({ text, incident, ctx })
          return { answered: true }
        },
      }),
    }),

    threads: (thread, plugin) => ({
      room: thread({
        describe: 'The conversation about one incident.',
        parts: [plugin.parts.progress],
        messages: { action: plugin.actions.investigate },
        access: {
          read: ({ thread, principal }) => sameOrg(thread, principal),
          participate: ({ thread, principal }) => sameOrg(thread, principal),
          stop: ({ thread, principal }) => sameOrg(thread, principal),
        },
      }),
    }),
  })
}

function sameOrg(thread: { orgId: string }, principal: { orgId: string; userId?: string }) {
  return viewerOf(principal) !== undefined && thread.orgId === principal.orgId
}

export type IncidentsPlugin = ReturnType<typeof createIncidentsPlugin>
