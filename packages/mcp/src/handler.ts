import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  createMcpHandler as createSdkHandler,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
} from '@modelcontextprotocol/server'
import type { McpEndpoint, McpServerFactory } from '@praxem/core'

import type { McpCaller, McpRuntime, McpServerOptions } from './options'
import { describeInput } from './schema'
import { buildServer } from './server'

export interface McpHandler extends McpEndpoint {
  /** Serve one request to the MCP endpoint, with a body a framework already parsed. */
  fetch: (request: Request, options?: { parsedBody?: unknown }) => Promise<Response>
}

/**
 * A remote MCP server for a Praxem app: one `exec` tool over the actions whose
 * `surfaces` include `'mcp'`, called as the person `authenticate` names.
 *
 * Authentication and what a token is granted are the app's; this serves the
 * protocol around them.
 */
export function createMcpHandler<Token>(
  praxem: { runtime: McpRuntime },
  options: McpServerOptions<Token>,
): McpHandler {
  const { runtime } = praxem
  assertDescribable(runtime, options)

  const metadataUrl = options.resource
    ? getOAuthProtectedResourceMetadataUrl(new URL(options.resource.url))
    : undefined

  // The SDK hands each request's `AuthInfo` object on to the server factory, so
  // it keys the caller; AuthInfo's own fields are the app's to interpret and stay empty.
  const callers = new WeakMap<AuthInfo, McpCaller<Token>>()
  const sdk = createSdkHandler(({ authInfo }) => {
    const caller = authInfo && callers.get(authInfo)
    if (!caller) throw new Error('@praxem/mcp: a request reached the server without a caller.')
    return buildServer(runtime, caller, options)
  })

  return {
    async fetch(request, fetchOptions = {}) {
      const caller = await options.authenticate(request)
      if (!caller) {
        return bearerAuthChallengeResponse(
          new OAuthError(OAuthErrorCode.InvalidToken, 'Sign in to continue'),
          metadataUrl ? { resourceMetadataUrl: metadataUrl } : {},
        )
      }
      const authInfo: AuthInfo = {
        token: '',
        clientId: '',
        scopes: [],
        ...(metadataUrl ? { resourceMetadataUrl: metadataUrl } : {}),
      }
      callers.set(authInfo, caller)
      return sdk.fetch(request, { ...fetchOptions, authInfo })
    },

    metadataPath: metadataUrl ? new URL(metadataUrl).pathname : undefined,

    metadata() {
      const { resource } = options
      if (!resource) return new Response(null, { status: 404 })
      return Response.json({
        resource: resource.url,
        authorization_servers: resource.authorizationServers,
        bearer_methods_supported: ['header'],
        resource_name: resource.name ?? options.name,
        ...(resource.scopesSupported ? { scopes_supported: resource.scopesSupported } : {}),
      })
    },

    close: () => sdk.close(),
  }
}

/**
 * The MCP server for `createPraxem({ mcp })`, which serves it at
 * `<prefix>/mcp` wherever Praxem is mounted and checks it against the app.
 *
 * ```ts
 * createPraxem({ app, mcp: mcp({ name: 'notes', authenticate }) })
 * ```
 */
export function mcp<Token>(options: McpServerOptions<Token>): McpServerFactory {
  return (runtime) => createMcpHandler({ runtime }, options)
}

/**
 * Refuses, at startup, an action offered to MCP whose input a model could not
 * be shown: it would guess, fail validation, and guess again.
 */
function assertDescribable<Token>(runtime: McpRuntime, options: McpServerOptions<Token>): void {
  const blind = Object.values(runtime.app.actions)
    .filter((action) => action.surfaces?.includes('mcp'))
    .filter((action) => action.input && !describeInput(action.input, options.toJsonSchema))
    .map((action) => action.id)
  if (blind.length === 0) return
  throw new Error(
    `@praxem/mcp: ${blind.join(', ')} ${blind.length === 1 ? 'is' : 'are'} offered to MCP, but ` +
      'the input schema cannot describe itself as JSON Schema, so a model could not be shown ' +
      'what to send. Use a schema library that implements Standard JSON Schema (zod ≥ 4.2), ' +
      'or pass `toJsonSchema`.',
  )
}
