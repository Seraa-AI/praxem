import type { Action, ActionRecord, Caller } from './action.js'
import { validate } from './schema.js'

export class ActionNotFoundError extends Error {
  constructor(name: string) {
    super(`Unknown action: ${name}`)
    this.name = 'ActionNotFoundError'
  }
}

export interface RuntimeConfig<Ctx, Actions extends ActionRecord<Ctx>> {
  actions: Actions
  /** Builds the per-call context (db handles, session, ...). */
  createContext?: (request?: Request) => Ctx | Promise<Ctx>
}

export interface CallOptions {
  caller?: Caller
  signal?: AbortSignal
}

/** Serialized description of one action — what gets handed to a model as a tool. */
export interface ActionManifestEntry {
  name: string
  describe: string
  readonly: boolean
}

export class Runtime<Ctx, Actions extends ActionRecord<Ctx>> {
  constructor(private readonly config: RuntimeConfig<Ctx, Actions>) {}

  get actions(): Actions {
    return this.config.actions
  }

  /** Every action, described for a model. Serializable JSON schemas come with the real design. */
  manifest(): ActionManifestEntry[] {
    return Object.entries(this.config.actions).map(([name, action]) => ({
      name,
      describe: action.describe,
      readonly: action.readonly ?? false,
    }))
  }

  async call<K extends keyof Actions & string>(
    name: K,
    input?: Actions[K]['_types']['input'],
    options: CallOptions = {},
  ): Promise<Actions[K]['_types']['output']> {
    const action: Action<Ctx, any, unknown> | undefined = this.config.actions[name]
    if (!action) throw new ActionNotFoundError(name)

    const parsed = action.input ? await validate(action.input, input) : undefined
    const ctx = ((await this.config.createContext?.()) ?? undefined) as Ctx

    return (await action.handler({
      input: parsed,
      context: { ctx, caller: options.caller ?? { type: 'user' }, signal: options.signal },
    })) as Actions[K]['_types']['output']
  }

  /** Minimal HTTP entry point: POST { action, input } -> { result } | { error }. */
  async handleRequest(request: Request): Promise<Response> {
    if (request.method === 'GET') return json({ actions: this.manifest() })
    if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

    let body: { action?: string; input?: unknown; caller?: Caller }
    try {
      body = (await request.json()) as typeof body
    } catch {
      return json({ error: 'Invalid JSON body' }, 400)
    }

    if (!body.action) return json({ error: 'Missing "action"' }, 400)

    try {
      const result = await this.call(
        body.action as keyof Actions & string,
        body.input,
        body.caller ? { caller: body.caller } : {},
      )
      return json({ result })
    } catch (error) {
      const status = error instanceof ActionNotFoundError ? 404 : 400
      return json({ error: error instanceof Error ? error.message : 'Unknown error' }, status)
    }
  }
}

export function createRuntime<Ctx, Actions extends ActionRecord<Ctx>>(
  config: RuntimeConfig<Ctx, Actions>,
): Runtime<Ctx, Actions> {
  return new Runtime(config)
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
