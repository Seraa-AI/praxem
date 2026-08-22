import type { ActionRecord, Caller } from './action.js'
import type { ActionManifestEntry, Runtime } from './runtime.js'

/** Anything that can execute an action by name — HTTP, in-process, or a test double. */
export interface Transport {
  call(
    name: string,
    input: unknown,
    options: { caller?: Caller; signal?: AbortSignal },
  ): Promise<unknown>
  manifest?(): Promise<ActionManifestEntry[]>
}

export interface HttpTransportOptions {
  url: string
  fetch?: typeof globalThis.fetch
  headers?: Record<string, string> | (() => Record<string, string>)
}

export function httpTransport(options: HttpTransportOptions): Transport {
  const doFetch = options.fetch ?? globalThis.fetch
  const headers = () =>
    typeof options.headers === 'function' ? options.headers() : (options.headers ?? {})

  return {
    async call(name, input, { caller, signal }) {
      const response = await doFetch(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers() },
        body: JSON.stringify({ action: name, input, caller }),
        ...(signal ? { signal } : {}),
      })
      const body = (await response.json()) as { result?: unknown; error?: string }
      if (!response.ok || body.error)
        throw new Error(body.error ?? `Request failed (${response.status})`)
      return body.result
    },
    async manifest() {
      const response = await doFetch(options.url, { headers: headers() })
      const body = (await response.json()) as { actions: ActionManifestEntry[] }
      return body.actions
    },
  }
}

/** Calls a runtime in the same process — used by server components and tests. */
export function directTransport<Ctx, Actions extends ActionRecord<Ctx>>(
  runtime: Runtime<Ctx, Actions>,
): Transport {
  return {
    call: (name, input, options) =>
      runtime.call(name as keyof Actions & string, input as never, options),
    manifest: async () => runtime.manifest(),
  }
}

/** Typed caller: `client.addTask({ title })`, inferred from the runtime's actions. */
export type Client<Actions extends ActionRecord<any>> = {
  [K in keyof Actions]: (
    input: Actions[K]['_types']['input'],
    options?: { caller?: Caller; signal?: AbortSignal },
  ) => Promise<Actions[K]['_types']['output']>
}

export function createClient<Actions extends ActionRecord<any>>(
  transport: Transport,
): Client<Actions> {
  return new Proxy({} as Client<Actions>, {
    get(_target, name: string) {
      return (input: unknown, options: { caller?: Caller; signal?: AbortSignal } = {}) =>
        transport.call(name, input, options)
    },
  })
}
