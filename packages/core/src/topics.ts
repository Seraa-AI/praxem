import type { Topic } from '@praxem/protocol'
import type { Principal } from './context'
import type { InferIn, InferOut, StandardSchemaV1 } from './schema'

/** A list by the name a resource claims, and the topic's key when it has one. */
export interface CollectionRef {
  name: string
  key?: string
}

/**
 * The app owns its topic vocabulary. The runtime cannot know what scopes an app
 * will project, so it only guarantees two things:
 *
 *  1. every declared resource gets a default identity topic automatically (§8),
 *  2. anything beyond that is a topic the app declares, with typed params.
 *
 * `TopicScheme` is the seam. Swap it and every topic string in the system
 * changes shape without touching the protocol, the client or plugin code.
 */
export interface TopicScheme {
  thread(threadId: string): Topic
  resource(type: string, id: string): Topic
  collection(name: string, key?: string): Topic
  /**
   * Where a change to any record of `type` in this organization is announced,
   * for reads computed from many records. Scoped by organization because it
   * goes out on every write: unscoped, each write would wake every open page
   * watching that type in every organization.
   */
  type(orgId: string, type: string): Topic
  /**
   * Inverse of `thread`. The scheme owns both directions so nothing else in the
   * system ever parses a topic string — replay asks the scheme instead.
   */
  threadIdOf(topic: Topic): string | undefined
  /** Inverse of `resource`, so a join can be authorized against the record it names. */
  resourceOf(topic: Topic): { type: string; id: string } | undefined
  /** Inverse of `collection`. */
  collectionOf(topic: Topic): CollectionRef | undefined
  /** Inverse of `type`. */
  typeOf(topic: Topic): { orgId: string; type: string } | undefined
  /**
   * Where processes talk to each other about a thread, rather than to clients.
   *
   * A separate scope because cancellation is not a projection: it is addressed
   * to whichever process is running the work, and a browser has no business
   * receiving it. `Session` refuses to join anything under this prefix, so the
   * separation is enforced rather than assumed.
   */
  control(threadId: string): Topic
  /** Where processes are told to re-check their live sockets. A control topic. */
  sessionControl(): Topic
  /** Whether a topic belongs to the control plane. */
  isControl(topic: Topic): boolean
}

/**
 * Used when an app does not supply its own. Hierarchical strings because they
 * stay readable in logs and map cleanly onto Redis keys.
 */
export const defaultTopicScheme: TopicScheme = {
  thread: (threadId) => `thread/${threadId}`,
  resource: (type, id) => `resource/${type}/${id}`,
  collection: (name, key) => (key ? `collection/${name}/${key}` : `collection/${name}`),
  type: (orgId, type) => `changes/${type}/${orgId}`,
  threadIdOf: (topic) => {
    const [head, id, ...rest] = topic.split('/')
    return head === 'thread' && id && rest.length === 0 ? id : undefined
  },
  resourceOf: (topic) => {
    const [head, type, ...rest] = topic.split('/')
    const id = rest.join('/')
    return head === 'resource' && type && id ? { type, id } : undefined
  },
  collectionOf: (topic) => {
    const [head, name, ...rest] = topic.split('/')
    if (head !== 'collection' || !name) return undefined
    return rest.length > 0 ? { name, key: rest.join('/') } : { name }
  },
  // The type first and the organization after it, whole: an organization id may
  // contain a slash, and a type name may not.
  typeOf: (topic) => {
    const [head, type, ...rest] = topic.split('/')
    const orgId = rest.join('/')
    return head === 'changes' && type && orgId ? { orgId, type } : undefined
  },
  control: (threadId) => `control/thread/${threadId}`,
  sessionControl: () => 'control/sessions',
  isControl: (topic) => topic.startsWith('control/'),
}

// ---------------------------------------------------------------------------
// App-declared topics
// ---------------------------------------------------------------------------

export interface TopicDefinition<S extends StandardSchemaV1 | undefined> {
  /** Params the topic is addressed by. Omit for a singleton scope. */
  params?: S
  /** Builds the routing key. The app decides the string entirely. */
  key: (params: S extends StandardSchemaV1 ? InferOut<S> : void) => Topic
  describe?: string
  /**
   * The inverse of `key`: for a topic with params, the params a topic string
   * names, or `undefined` when it is not this topic; for one without, whether
   * the string is this topic. Needed for a client to join it — a join arrives
   * as a string, and without this nothing can say which topic it is or for what.
   */
  parse?: (topic: Topic) => TopicParse<S>
  /**
   * Who may join it over the socket, given the params `parse` read and
   * validated. Without one, no client may: a topic carries whatever the app
   * publishes to it, and an app-chosen name says nothing about whose it is.
   * The server can publish to it either way.
   */
  access?: (context: TopicAccessContext<S>) => boolean | Promise<boolean>
}

/** What `parse` returns: params, or for a topic without params, whether it matched. */
export type TopicParse<S extends StandardSchemaV1 | undefined> = S extends StandardSchemaV1
  ? InferIn<S> | undefined
  : boolean

export interface TopicAccessContext<S extends StandardSchemaV1 | undefined> {
  principal: Principal
  params: S extends StandardSchemaV1 ? InferOut<S> : void
}

export interface TopicBuilder<
  S extends StandardSchemaV1 | undefined = any,
  Name extends string = string,
> {
  readonly kind: 'topic'
  /** Assigned by `definePlugin` from the key in the `topics` map. */
  readonly name: Name
  readonly params: S
  readonly describe: string | undefined
  readonly key: (params: S extends StandardSchemaV1 ? InferOut<S> : void) => Topic
  readonly parse: ((topic: Topic) => TopicParse<S>) | undefined
  readonly access: ((context: TopicAccessContext<S>) => boolean | Promise<boolean>) | undefined
  readonly _params: S extends StandardSchemaV1 ? InferIn<S> : void
}

/**
 * Declare a domain-specific projection scope:
 *
 * ```ts
 * topics: {
 *   board: defineTopic({
 *     params: z.object({ boardId: z.string() }),
 *     key: ({ boardId }) => `todos/board/${boardId}`,
 *   }),
 * }
 * ```
 *
 * Callers then get `app.topics.board({ boardId })` — a compile error if the
 * params are wrong, and no stringly-typed topic anywhere in app code.
 */
export function defineTopic<S extends StandardSchemaV1 | undefined = undefined>(
  definition: TopicDefinition<S>,
): TopicBuilder<S, string> {
  return {
    kind: 'topic',
    name: '',
    params: definition.params as S,
    describe: definition.describe,
    key: definition.key,
    parse: definition.parse,
    access: definition.access,
  } as TopicBuilder<S, string>
}

export type TopicRecord = Record<string, TopicBuilder<any, any>>

/** The callable form exposed on an app: `topics.board({ boardId: '42' })`. */
export type TopicCallers<Topics extends TopicRecord> = {
  [K in keyof Topics]: Topics[K]['_params'] extends void
    ? () => Topic
    : (params: Topics[K]['_params']) => Topic
}

export function topicCallers<Topics extends TopicRecord>(topics: Topics): TopicCallers<Topics> {
  const callers = {} as Record<string, (params?: unknown) => Topic>
  for (const [name, builder] of Object.entries(topics)) {
    callers[name] = (params?: unknown) => builder.key(params as never)
  }
  return callers as TopicCallers<Topics>
}
