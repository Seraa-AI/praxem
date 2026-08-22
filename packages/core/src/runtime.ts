import type { ErrorCode, ServerFrame, ThreadEvent, Topic } from '@noda/protocol'
import type { Action } from './action'
import type { InferencePort } from './ai'
import type { Backplane, Subscription } from './backplane'
import type { App, AnyPlugin } from './plugin'
import type { PartRecord } from './part'
import type { Principal, RuntimeEnv, TraceMeta } from './context'
import type { ThreadStore, ThreadWriter } from './thread'
import type { TopicScheme } from './topics'
import { ChangeSet, trackStores, type StoreRecord } from './store'
import { defaultTopicScheme } from './topics'
import { nullThreadWriter } from './thread'
import { validate, ValidationError } from './schema'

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
  ai: InferencePort
  backplane: Backplane
  threads: ThreadStore
  /** Override to own the topic vocabulary end to end. */
  topics?: TopicScheme
  /** Ids for invocations, messages and parts. Injected so tests stay deterministic. */
  newId?: (prefix: string) => string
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
}

/** One action, described for a model (brief §5, §18). */
export interface ActionManifestEntry {
  id: string
  describe: string | undefined
  readonly: boolean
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
  }

  manifest(): ActionManifestEntry[] {
    return Object.values(this.app.actions).map((action) => ({
      id: action.id,
      describe: action.describe,
      readonly: action.readonly ?? false,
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
    const controller = new AbortController()
    options.signal?.addEventListener('abort', () => controller.abort(options.signal?.reason))

    const trace: TraceMeta = {
      invocationId: this.newId('inv'),
      ...options.trace,
      ...(options.thread ? { threadId: options.thread.threadId, messageId: options.thread.messageId } : {}),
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
      ...facilities,
    }

    let output: unknown
    try {
      output = await action.execute(parsed as never, ctx as never)
    } catch (error) {
      // Nothing was published: the ChangeSet is discarded with the failure.
      throw asRuntimeError(error)
    }

    if (action.output) output = await validateOrThrow(action.output, output)

    await this.project(changeSet)
    return { output: output as T, changes: changeSet.changes() }
  }

  /** Publish everything the invocation touched, after it succeeded (brief §9). */
  private async project(changeSet: ChangeSet): Promise<void> {
    for (const change of changeSet.changes()) {
      if (change.kind === 'updated') {
        await this.publish(this.topics.resource(change.ref.type, change.ref.id), {
          t: 'resource.updated',
          resource: change.ref,
          data: change.data,
        })
      } else if (change.kind === 'deleted') {
        await this.publish(this.topics.resource(change.ref.type, change.ref.id), {
          t: 'resource.deleted',
          resource: change.ref,
        })
      } else {
        await this.publish(this.topics.collection(change.collection, change.key), {
          t: 'collection.invalidated',
          collection: change.collection,
          ...(change.key ? { key: change.key } : {}),
        })
      }
    }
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
      trackStores((plugin.store?.({ principal: call.principal }) ?? {}) as StoreRecord, changeSet)

    return {
      principal: call.principal,
      signal: call.signal,
      trace: call.trace,
      stores: { forCurrentPlugin: stores },
      ai: this.options.ai,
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

  /** Typed writer over the thread event log — the only way an action reaches a client. */
  threadWriter(threadId: string, messageId: string): ThreadWriter<PartRecord> {
    const emit = (id: string, name: string, data: unknown) =>
      this.emitThreadEvent(threadId, { type: 'message.part', messageId, part: { id, name, data } })

    return {
      active: true,
      text: (text) => emit(this.newId('part'), 'text', { text }),
      part: (name, data) => emit(this.newId('part'), name, data),
      update: (partId, name, data) => emit(partId, name, data),
      partId: () => this.newId('part'),
    }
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

let counter = 0
function defaultNewId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${(++counter).toString(36)}`
}

export type { Action }
