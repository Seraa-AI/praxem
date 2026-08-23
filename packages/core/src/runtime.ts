import type { ErrorCode, ServerFrame, ThreadEvent, Topic } from '@noda/protocol'
import type { Action, ActionEffect } from './action'
import type { Resource, ResourceListInput } from './resource'
import type { Backplane, Subscription } from './backplane'
import type { App, AnyPlugin } from './plugin'
import type { PartRecord } from './part'
import type { Principal, RuntimeEnv, TraceMeta } from './context'
import type { ThreadStore, ThreadWrite, ThreadWriter } from './thread'
import type { TopicScheme } from './topics'
import {
  ChangeSet,
  trackStores,
  type Change,
  type ResourceVersion,
  type StoreRecord,
} from './store'
import { defaultTopicScheme } from './topics'
import { nullThreadWriter } from './thread'
import { validate, ValidationError } from './schema'
import type { StandardSchemaV1 } from './schema'

export class RuntimeError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'RuntimeError'
  }
}

export interface RuntimeOptions {
  app: App<any>
  backplane: Backplane
  threads: ThreadStore
  /** Override to own the topic vocabulary end to end. */
  topics?: TopicScheme
  /** Ids for invocations, messages and parts. Injected so tests stay deterministic. */
  newId?: (prefix: string) => string
  /**
   * Reports conditions that are wrong but not fatal — an unvalidated output, a
   * schema mismatch after a commit. Defaults to `console.warn`; pass a function
   * to route them somewhere, or a no-op to silence them.
   */
  onWarning?: (message: string, context: { actionId?: string }) => void
  /**
   * When resource changes reach subscribers.
   *
   * `on-commit` (default) publishes each mutation as it commits, so a client
   * watching a Todo sees pending -> running -> completed while a long action is
   * still running (idea doc §31-32). Nothing uncommitted is published: the store
   * write has already happened when the change is announced.
   *
   * `on-success` holds every change until the action returns — the right choice
   * for a transactional store, where nothing is durable until commit (brief §9).
   */
  projection?: 'on-commit' | 'on-success'
}

export interface InvokeOptions {
  principal: Principal
  signal?: AbortSignal
  /** Set when the invocation belongs to a thread's assistant message. */
  thread?: { threadId: string; messageId: string }
  trace?: Partial<TraceMeta>
}

export interface InvokeResult<T = unknown> {
  output: T
  /** What the invocation touched — already projected by the time this returns. */
  changes: ReturnType<ChangeSet['changes']>
  /** Resources found in the output, for a client to normalize by identity. */
  resources: ResourceEnvelope[]
}

/** One resource lifted out of an action's output, with its identity attached. */
export interface ResourceEnvelope {
  type: string
  id: string
  version?: ResourceVersion
  data: unknown
}

/** One action, described for a caller (brief §5, §18). */
export interface ActionManifestEntry {
  id: string
  describe: string | undefined
  effect: ActionEffect
}

export class Runtime {
  readonly app: App<any>
  readonly topics: TopicScheme
  private readonly options: RuntimeOptions
  private readonly newId: (prefix: string) => string

  constructor(options: RuntimeOptions) {
    this.options = options
    this.app = options.app
    this.topics = options.topics ?? defaultTopicScheme
    this.newId = options.newId ?? defaultNewId
    this.warnAboutUncheckedOutput()
  }

  /**
   * An action with no output schema returns unchecked data to a typed client,
   * which is exactly the gap the input schema exists to close. Warned once at
   * construction rather than per call, so it is noise a developer can act on
   * instead of noise they learn to scroll past.
   */
  private warnAboutUncheckedOutput(): void {
    const unchecked = Object.values(this.app.actions)
      .filter((action) => !action.output)
      .map((action) => action.id)

    if (unchecked.length === 0) return

    const warn = this.options.onWarning ?? defaultWarning
    warn(
      `No output schema on ${unchecked.length} action(s): ${unchecked.join(', ')}. ` +
        'Their results cross the wire unvalidated.',
      {},
    )
  }

  manifest(): ActionManifestEntry[] {
    return Object.values(this.app.actions).map((action) => ({
      id: action.id,
      describe: action.describe,
      effect: effectOf(action),
    }))
  }

  /**
   * Run one action. Input is validated, facilities are composed, mutations are
   * recorded, and resource snapshots publish only after success (brief §9).
   */
  async invoke<T = unknown>(
    actionId: string,
    input?: unknown,
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<InvokeResult<T>> {
    const action = this.app.actions[actionId]
    const plugin = this.app.pluginOf[actionId]
    if (!action || !plugin) throw new RuntimeError('not_found', `Unknown action: ${actionId}`)

    const parsed = action.input ? await validateOrThrow(action.input, input) : undefined
    const changeSet = new ChangeSet()
    const projection = this.options.projection ?? 'on-commit'
    if (projection === 'on-commit') {
      changeSet.onCommit((change) => {
        void this.projectChange(change)
      })
    }
    const controller = new AbortController()
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason))

    const trace: TraceMeta = {
      invocationId: this.newId('inv'),
      ...options.trace,
      ...(options.thread
        ? { threadId: options.thread.threadId, messageId: options.thread.messageId }
        : {}),
    }

    const env = this.envFor(plugin, changeSet, {
      principal: options.principal,
      signal: controller.signal,
      trace,
      thread: options.thread,
    })

    const facilities = action.context ? await action.context(env) : {}
    const ctx = {
      principal: env.principal,
      signal: env.signal,
      trace: env.trace,
      invoke: env.invoke,
      // A plugin's own stores are base context, not a composed facility: the
      // plugin declared them once, and no action varies in whether it has them.
      ...(plugin.store ? { store: env.stores.forCurrentPlugin() } : {}),
      ...facilities,
    }

    let output: unknown
    try {
      output = await action.execute(parsed as never, ctx as never)
    } catch (error) {
      // Nothing was published: the ChangeSet is discarded with the failure.
      throw asRuntimeError(error)
    }

    if (action.output) {
      output = await this.validateOutput(action, output)
    }

    if (projection === 'on-success') await this.project(changeSet)
    return {
      output: output as T,
      changes: changeSet.changes(),
      resources: this.envelopesFrom(action, output),
    }
  }

  /**
   * A schema nothing checks is decoration, so output is parsed too — but the
   * response to a bad payload depends on what already happened.
   *
   * A read has changed nothing, so it throws. A mutation has already committed
   * by this point, and discarding a successful write to punish a schema
   * mismatch loses more than it protects: the caller is left believing nothing
   * happened while the database says otherwise. So it reports loudly and
   * returns what the action produced.
   */
  private async validateOutput(
    action: Action<any, any, any, any>,
    output: unknown,
  ): Promise<unknown> {
    if (!action.output) return output

    try {
      return await validate(action.output, output)
    } catch (error) {
      const detail = error instanceof ValidationError ? error.message : String(error)

      if (effectOf(action) === 'read') {
        throw new RuntimeError('validation_failed', `Invalid output from "${action.id}": ${detail}`)
      }

      this.options.onWarning?.(
        `Invalid output from "${action.id}" after it already committed: ${detail}`,
        { actionId: action.id },
      )
      return output
    }
  }

  /**
   * Search one resource type. The uniform half of discovery: every resource
   * answers the same input shape, so a caller searching six types writes one
   * mapping rather than six.
   */
  async list(
    type: string,
    input: ResourceListInput = {},
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<{ items: unknown[]; nextCursor?: string; resources: ResourceEnvelope[] }> {
    const { resource, ctx } = await this.discoveryContext(type, options)

    if (!resource.list) {
      throw new RuntimeError('not_found', `Resource "${type}" is not searchable`)
    }

    const result = await resource.list(input, ctx)
    return {
      items: result.items,
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
      resources: this.envelopesOf(type, result.items),
    }
  }

  /** Batch fetch by identity. Missing ids are omitted, never returned as null. */
  async resolve(
    type: string,
    ids: string[],
    options: InvokeOptions = { principal: { orgId: 'default' } },
  ): Promise<{ items: unknown[]; resources: ResourceEnvelope[] }> {
    const { resource, ctx } = await this.discoveryContext(type, options)

    if (!resource.resolve) {
      throw new RuntimeError('not_found', `Resource "${type}" cannot be resolved`)
    }

    const items = await resource.resolve(ids, ctx)
    return { items, resources: this.envelopesOf(type, items) }
  }

  /**
   * Discovery runs with the same facilities an action would get — the plugin's
   * stores and the caller's principal — but records no changes, because it
   * reads.
   */
  private async discoveryContext(
    type: string,
    options: InvokeOptions,
  ): Promise<{ resource: Resource<any, any, any, any>; ctx: unknown }> {
    const resource = this.app.resources[type]
    const plugin = this.app.pluginOfResource[type]
    if (!resource || !plugin) throw new RuntimeError('not_found', `Unknown resource: ${type}`)

    const controller = new AbortController()
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason))

    const env = this.envFor(plugin, new ChangeSet(), {
      principal: options.principal,
      signal: controller.signal,
      trace: { invocationId: this.newId('read') },
    })

    return {
      resource,
      ctx: {
        principal: env.principal,
        signal: env.signal,
        trace: env.trace,
        invoke: env.invoke,
        ...(plugin.store ? { store: env.stores.forCurrentPlugin() } : {}),
      },
    }
  }

  /**
   * Lift the resources an action declared out of its output.
   *
   * Only what `returns` names is extracted. Nothing is inferred from the shape
   * of the payload — a heuristic that writes anything resource-shaped into the
   * cache is a heuristic that eventually writes the wrong object under a real
   * identity.
   */
  private envelopesFrom(action: Action<any, any, any, any>, output: unknown): ResourceEnvelope[] {
    const declaration = action.returns
    if (!declaration || output === undefined || output === null) return []

    if (typeof declaration === 'string') return this.envelopesOf(declaration, output)

    if (typeof output !== 'object') return []
    const record = output as Record<string, unknown>

    return Object.entries(declaration).flatMap(([property, type]) =>
      this.envelopesOf(type, record[property]),
    )
  }

  /** One value or an array of them, each resolved against its resource. */
  private envelopesOf(type: string, value: unknown): ResourceEnvelope[] {
    if (value === undefined || value === null) return []

    const resource = this.app.resources[type]
    if (!resource) return []

    const entities = Array.isArray(value) ? value : [value]

    return entities.flatMap((entity): ResourceEnvelope[] => {
      if (!entity || typeof entity !== 'object') return []
      const id = (entity as Record<string, unknown>)[resource.key]
      if (typeof id !== 'string' && typeof id !== 'number') return []

      const version = resource.versionOf(entity)
      return [
        {
          type,
          id: String(id),
          ...(version !== undefined ? { version } : {}),
          data: entity,
        },
      ]
    })
  }

  /** Publish everything the invocation touched (brief §9). */
  private async project(changeSet: ChangeSet): Promise<void> {
    for (const change of changeSet.changes()) await this.projectChange(change)
  }

  /** Publish one change to the topic its resource or collection projects onto. */
  private async projectChange(change: Change): Promise<void> {
    if (change.kind === 'updated') {
      await this.publish(this.topics.resource(change.ref.type, change.ref.id), {
        t: 'resource.updated',
        resource: change.ref,
        data: change.data,
        ...(change.version !== undefined ? { version: change.version } : {}),
      })
      return
    }
    if (change.kind === 'deleted') {
      await this.publish(this.topics.resource(change.ref.type, change.ref.id), {
        t: 'resource.deleted',
        resource: change.ref,
        ...(change.version !== undefined ? { version: change.version } : {}),
      })
      return
    }
    await this.publish(this.topics.collection(change.collection, change.key), {
      t: 'collection.invalidated',
      collection: change.collection,
      ...(change.key ? { key: change.key } : {}),
    })
  }

  publish(topic: Topic, frame: ServerFrame): Promise<void> {
    return this.options.backplane.publish(topic, frame)
  }

  subscribe(topic: Topic, handler: (frame: ServerFrame) => void): Promise<Subscription> {
    return this.options.backplane.subscribe(topic, handler)
  }

  get threadStore(): ThreadStore {
    return this.options.threads
  }

  /** Append a thread event, persist its cursor, and project it to the thread topic. */
  async emitThreadEvent(threadId: string, event: ThreadEvent): Promise<void> {
    const cursor = await this.options.threads.append(threadId, event)
    await this.publish(this.topics.thread(threadId), { t: 'thread.event', threadId, cursor, event })
  }

  id(prefix: string): string {
    return this.newId(prefix)
  }

  private envFor(
    plugin: AnyPlugin,
    changeSet: ChangeSet,
    call: {
      principal: Principal
      signal: AbortSignal
      trace: TraceMeta
      thread?: { threadId: string; messageId: string } | undefined
    },
  ): RuntimeEnv {
    const stores = () =>
      trackStores(
        (plugin.store?.({ principal: call.principal }) ?? {}) as StoreRecord,
        changeSet,
        (type, entity) => this.app.resources[type]?.versionOf(entity),
      )

    return {
      principal: call.principal,
      signal: call.signal,
      trace: call.trace,
      stores: { forCurrentPlugin: stores },
      thread: call.thread
        ? this.threadWriter(call.thread.threadId, call.thread.messageId)
        : nullThreadWriter(),
      invoke: async (actionId, input) => {
        const result = await this.invoke(actionId, input, {
          principal: call.principal,
          signal: call.signal,
          trace: { parentInvocationId: call.trace.invocationId },
          ...(call.thread ? { thread: call.thread } : {}),
        })
        return result.output
      },
    }
  }

  /**
   * Typed writer over the thread event log — the only way an action reaches a
   * client. Two properties matter here:
   *
   *  - every payload is validated against its registered part schema before it
   *    is persisted or published (brief §24),
   *  - text deltas accumulate server-side, so each event carries a full snapshot
   *    of the part and replay after reconnect stays trivial (brief §9).
   */
  threadWriter(threadId: string, messageId: string): ThreadWriter<PartRecord> {
    const texts = new Map<string, string>()

    const emit = async (id: string, name: string, data: unknown): Promise<string> => {
      const part = this.app.parts[name]
      const payload = part ? await validatePart(name, part.schema, data) : data
      await this.emitThreadEvent(threadId, {
        type: 'message.part',
        messageId,
        part: { id, name, data: payload },
      })
      return id
    }

    const writer: ThreadWriter<PartRecord> = {
      active: true,
      write: (part) => {
        const id = part.id ?? this.newId('part')
        return isTextWrite(part) ? writer.text(part.delta, { id }) : emit(id, part.type, part.data)
      },
      text: (delta, options) => {
        const id = options?.id ?? this.newId('part')
        const text = (texts.get(id) ?? '') + delta
        texts.set(id, text)
        return emit(id, 'text', { text })
      },
      async pipe(source) {
        for await (const part of source) await writer.write(part)
      },
      partId: () => this.newId('part'),
    }

    return writer
  }
}

/** Text deltas are the one write the runtime itself owns, so it narrows here. */
function isTextWrite(
  part: ThreadWrite<PartRecord>,
): part is { type: 'text'; delta: string; id?: string } {
  return part.type === 'text' && 'delta' in part
}

async function validatePart(
  name: string,
  schema: StandardSchemaV1,
  data: unknown,
): Promise<unknown> {
  try {
    return await validate(schema, data)
  } catch (error) {
    const detail = error instanceof ValidationError ? error.message : String(error)
    throw new RuntimeError('validation_failed', `Invalid payload for part "${name}": ${detail}`)
  }
}

export function createRuntime(options: RuntimeOptions): Runtime {
  return new Runtime(options)
}

async function validateOrThrow<S extends Parameters<typeof validate>[0]>(
  schema: S,
  value: unknown,
): Promise<unknown> {
  try {
    return await validate(schema, value)
  } catch (error) {
    if (error instanceof ValidationError) throw new RuntimeError('validation_failed', error.message)
    throw error
  }
}

function asRuntimeError(error: unknown): RuntimeError {
  if (error instanceof RuntimeError) return error
  if (error instanceof ValidationError) return new RuntimeError('validation_failed', error.message)
  if (error instanceof Error && error.name === 'AbortError') {
    return new RuntimeError('aborted', error.message)
  }
  return new RuntimeError('action_failed', error instanceof Error ? error.message : String(error))
}

/** Mutation is the safe default; a read must say so. */
function effectOf(action: Action<any, any, any, any>): ActionEffect {
  return action.effect ?? 'mutate'
}

function defaultWarning(message: string): void {
  console.warn(`[noda] ${message}`)
}

let counter = 0
function defaultNewId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${(++counter).toString(36)}`
}

export type { Action }
