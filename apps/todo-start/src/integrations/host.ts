import {
  RuntimeError,
  type AnyPlugin,
  type ExtensionHost,
  type Guard,
  type Middleware,
  type Principal,
  type Runtime,
} from '@praxem/core'
import { exposure, integration, integrationServer } from './contract'
import {
  PENDING_CONNECTION_TTL_MS,
  approvals,
  connectionTable,
  fingerprintOf,
  pendingConnections,
} from './services'

/**
 * A surface may reach only an action that surface was offered.
 *
 * Seraa checks this inside `PluginActionService.run`; here it is a guard, so
 * `can`, `tools()` and the manifest give the same answer before anything is
 * called. An integration action that declares no exposure must be the host's
 * alone, `exposure: 'server'`, which the runtime keeps from every client and
 * model; one that declares neither is reachable by nobody.
 */
const exposed: Guard = ({ action, plugin, invocation }) => {
  if (!action || !integration.get(plugin)) return true
  const declared = exposure.get(action)
  if (!declared) return action.exposure === 'server'
  return invocation.surface === 'ui' ? declared.ui !== undefined : declared.agent !== undefined
}

/**
 * A connection-scoped plugin is reachable only by someone who connected it.
 * Discovery reads are covered too, since its resources come from that account.
 */
const connected: Guard = ({ plugin, principal }) => {
  const contract = integration.get(plugin)
  if (contract?.access.kind !== 'connection') return true
  return connectionTable().usable(principal.orgId, principal.userId ?? '', plugin.id) !== undefined
}

/**
 * An agent's write runs only once a person has agreed to that very call.
 *
 * Seraa keeps approval orchestration outside the action and passes
 * `approved: true` once its SDK's gate has passed. The same split holds here:
 * the agent harness proposes a call under its `callId`, a person approves it
 * through `integrations.approve`, and this refuses any agent write whose call
 * id carries no matching approval. Middleware rather than a guard because the
 * call id is part of the invocation, which a guard never sees.
 */
const approvedByAPerson =
  (integrationPluginIds: ReadonlySet<string>): Middleware =>
  async (ctx, next) => {
    const { invocation, principal, trace } = ctx
    if (invocation.surface !== 'agent' || invocation.effect === 'read') return next()
    if (!integrationPluginIds.has(invocation.pluginId)) return next()
    const approved =
      trace.callId !== undefined &&
      principal.userId !== undefined &&
      approvals().take({
        callId: trace.callId,
        actionId: invocation.id,
        orgId: principal.orgId,
        userId: principal.userId,
        // `input` here is already validated, as it was when the person approved.
        fingerprint: fingerprintOf(ctx.input),
      })
    if (!approved) {
      throw new RuntimeError('forbidden', `${invocation.id} needs confirming before it runs`)
    }
    return next()
  }

export interface IntegrationsHostOptions {
  /** Every plugin in the app, so watchers can find the ones that keep a connection current. */
  plugins: readonly AnyPlugin[]
  /**
   * How a watcher's poll is repeated. Defaults to an interval; a test passes
   * one it can drive.
   */
  every?: (run: () => Promise<void>, ms: number, signal: AbortSignal) => void
}

const interval: NonNullable<IntegrationsHostOptions['every']> = (run, ms, signal) => {
  const timer = setInterval(() => void run(), ms)
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
}

/** The two hosts this app's integration extensions need, for `createPraxem({ extensionHosts })`. */
export function integrationsHosts(options: IntegrationsHostOptions): ExtensionHost[] {
  const integrationPluginIds = new Set(
    options.plugins.filter((plugin) => integration.get(plugin)).map((plugin) => plugin.id),
  )
  const every = options.every ?? interval

  return [
    { extension: exposure, guards: [exposed] },
    {
      extension: integration,
      guards: [connected],
      middleware: [approvedByAPerson(integrationPluginIds)],
      // Once per deployment rather than once per web replica: every copy would
      // otherwise read the same changes and apply them as many times.
      roles: ['worker', 'combined'],
      onStart: ({ runtime, signal }) => {
        for (const plugin of options.plugins) {
          const watcher = integrationServer.of(plugin, runtime)?.watcher
          if (!watcher) continue
          if (!runtime.app.actions[`${plugin.id}.sync`]) {
            throw new Error(`${plugin.id} watches its provider but declares no "sync" action.`)
          }
          every(() => pollOnce(runtime, plugin), watcher.pollEveryMinutes * 60_000, signal)
        }
      },
    },
  ]
}

/** One pass of a plugin's watcher: discover per connection, then apply through `sync`. */
async function pollOnce(runtime: Runtime, plugin: AnyPlugin): Promise<void> {
  const watcher = integrationServer.of(plugin, runtime)?.watcher
  if (!watcher) return
  for (const row of connectionTable().rows.filter((row) => row.pluginId === plugin.id)) {
    const changed = await watcher.discover(row.account)
    if (changed.items.length === 0) continue
    try {
      await runtime.invoke(
        `${plugin.id}.sync`,
        { account: row.account, items: changed.items },
        {
          principal: { orgId: row.orgId, userId: row.userId },
          // Every worker that read this batch names it the same way, so the
          // runtime's claim lets one apply it and hands the rest its result.
          // Without a shared idempotency store (Redis in production) this
          // deduplicates within a process only.
          requestKey: `watch:${plugin.id}:${row.id}:${changed.cursor}`,
        },
      )
    } catch (error) {
      // Another worker holds this batch. It will commit; reading again next
      // pass is the safe way to find out whether it did.
      if (error instanceof RuntimeError && error.code === 'conflict' && error.retryable) continue
      throw error
    }
    // Moved past only once applied, so a failed apply is read again next pass.
    changed.commit()
  }
}

// ---------------------------------------------------------------------------
// OAuth: host routes, as in Seraa, around a plugin's connection driver
// ---------------------------------------------------------------------------

/**
 * Begin connecting a plugin. Returns where to send the browser, and the nonce
 * to set on it as a cookie: the callback requires it back.
 */
export function startConnection(
  runtime: Runtime,
  principal: Principal,
  pluginId: string,
): { url: string; nonce: string } {
  const plugin = runtime.app.plugins.find((candidate: AnyPlugin) => candidate.id === pluginId)
  const driver = plugin ? integrationServer.of(plugin, runtime)?.connection : undefined
  if (!driver || !principal.userId) {
    throw new RuntimeError('not_found', `${pluginId} has nothing to connect`)
  }
  const pending = pendingConnections()
  const now = Date.now()
  // Abandoned consent screens would otherwise accumulate for the life of the process.
  for (const [state, entry] of pending) if (entry.expiresAt <= now) pending.delete(state)

  const state = `state_${crypto.randomUUID()}`
  const nonce = crypto.randomUUID()
  pending.set(state, {
    orgId: principal.orgId,
    userId: principal.userId,
    pluginId,
    nonce,
    expiresAt: now + PENDING_CONNECTION_TTL_MS,
  })
  return { ...driver.start({ state }), nonce }
}

/**
 * The provider sent the browser back. Exchange the code, then record the
 * connection through `integrations.record` so the write projects — which is
 * what refreshes every open client's list without anyone asking.
 */
export async function completeConnection(
  runtime: Runtime,
  params: {
    state: string
    code: string
    /** From the cookie on the browser that came back. */
    nonce: string | undefined
    /** Whoever that browser is signed in as. */
    principal: Principal
  },
): Promise<void> {
  const pending = pendingConnections().get(params.state)
  const plugin = runtime.app.plugins.find(
    (candidate: AnyPlugin) => candidate.id === pending?.pluginId,
  )
  const driver = plugin ? integrationServer.of(plugin, runtime)?.connection : undefined
  if (!pending || !driver) throw new RuntimeError('forbidden', 'Unknown or finished connection')
  if (pending.expiresAt <= Date.now()) {
    pendingConnections().delete(params.state)
    throw new RuntimeError('forbidden', 'That connection took too long; start it again')
  }
  // Checked before the code is exchanged: a browser that did not begin this
  // round trip must not cause a grant to be redeemed, even one we then discard.
  if (
    params.nonce !== pending.nonce ||
    params.principal.orgId !== pending.orgId ||
    params.principal.userId !== pending.userId
  ) {
    throw new RuntimeError('forbidden', 'That connection was started somewhere else')
  }
  const { account } = await driver.complete({ code: params.code })
  await runtime.invoke(
    'integrations.record',
    { state: params.state, account },
    { principal: { orgId: pending.orgId, userId: pending.userId } },
  )
}

/**
 * The OAuth routes, for a host to mount beside Praxem's:
 *
 *     GET {prefix}/integrations/:pluginId/connect  -> redirect to the provider
 *     GET {prefix}/integrations/callback           -> record, then back to the app
 *
 * `undefined` for any other path, so the host falls through to Praxem's routes.
 */
export async function integrationRoute(
  runtime: Runtime,
  request: Request,
  principal: Principal,
  prefix = '/api',
): Promise<Response | undefined> {
  const url = new URL(request.url)
  const path = url.pathname.slice(prefix.length)
  if (request.method !== 'GET' || !path.startsWith('/integrations/')) return undefined

  if (path === '/integrations/callback') {
    await completeConnection(runtime, {
      state: url.searchParams.get('state') ?? '',
      code: url.searchParams.get('code') ?? '',
      nonce: cookie(request, NONCE_COOKIE),
      principal,
    })
    // Spent either way: a nonce is good for one round trip.
    return redirect(new URL('/', url).toString(), `${NONCE_COOKIE}=; ${COOKIE_SCOPE}; Max-Age=0`)
  }

  const connect = /^\/integrations\/([^/]+)\/connect$/.exec(path)
  if (!connect?.[1]) return undefined
  const started = startConnection(runtime, principal, decodeURIComponent(connect[1]))
  return redirect(
    started.url,
    `${NONCE_COOKIE}=${started.nonce}; ${COOKIE_SCOPE}; Max-Age=${PENDING_CONNECTION_TTL_MS / 1000}`,
  )
}

const NONCE_COOKIE = 'praxem_oauth_nonce'
// Lax, so the provider's top-level redirect back still carries it.
const COOKIE_SCOPE = 'Path=/; HttpOnly; Secure; SameSite=Lax'

function redirect(location: string, setCookie: string): Response {
  return new Response(null, { status: 302, headers: { location, 'set-cookie': setCookie } })
}

/** One cookie's value from a request, or `undefined`. */
export function cookie(request: Request, name: string): string | undefined {
  for (const pair of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...value] = pair.trim().split('=')
    if (key === name) return value.join('=')
  }
  return undefined
}
