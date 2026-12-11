import type { Principal, Runtime, ToolDescriptor } from '@praxem/core'

import type { ToJsonSchema } from './schema'

/** What `createMcpHandler` needs of a Praxem runtime. */
export type McpRuntime = Pick<Runtime, 'tools' | 'app'>

/** Who a request acts for, as the app's `authenticate` established it. */
export interface McpCaller<Token> {
  principal: Principal
  /** The app's own view of the credential: its claims, scopes, whatever `authorize` reads. */
  token: Token
}

/** An action, described for the app's `authorize`. */
export type McpTool = Omit<ToolDescriptor, 'call'>

/**
 * The app's answer to "may this call go ahead now?".
 *
 * `'allow'` runs it. `reauthorize` sends the client back to the authorization
 * server for these scopes — the complete set the token should carry, not only
 * the missing ones — with `403 insufficient_scope`, and the call runs once the
 * person approves and the client retries.
 */
export type McpDecision =
  'allow' | { reauthorize: readonly [string, ...string[]]; message?: string }

export interface McpServerOptions<Token> {
  /** The server's name, shown to the client and used in the tool's description. */
  name: string
  version?: string
  /**
   * Who this request acts for, or `null` to answer `401` and send the client to
   * sign in. The app verifies the credential its own way; Praxem reads nothing
   * from it but what this returns.
   */
  authenticate: (request: Request) => McpCaller<Token> | null | Promise<McpCaller<Token> | null>
  /**
   * Whether this caller's token is enough for this action now. Asked before
   * every `call`; leave it out and everything the guards admit runs.
   *
   * This is for what the token was granted. What a person may never do belongs
   * in the action's guards, which hide it rather than ask for approval.
   */
  authorize?: (call: { tool: McpTool } & McpCaller<Token>) => McpDecision | Promise<McpDecision>
  /**
   * RFC 9728 Protected Resource Metadata, so a client that gets `401` can find
   * where to sign in. Leave it out when clients are configured with a token.
   */
  resource?: {
    /** This server's public URL: the audience its tokens are issued for. */
    url: string
    authorizationServers: readonly string[]
    scopesSupported?: readonly string[]
    /** Shown on the client's sign-in screen. Defaults to `name`. */
    name?: string
  }
  /** What `learn` teaches: the app's own vocabulary, which no action describes. */
  learn?: Record<string, { summary: string; text: string }>
  /** Appended to the tool's description. */
  instructions?: string
  /** For schemas that can't describe themselves as JSON Schema. See `describeInput`. */
  toJsonSchema?: ToJsonSchema
}
