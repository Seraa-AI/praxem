import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import {
  createMemoryBackplane,
  createMemoryIdempotencyStore,
  createMemoryThreadStore,
  createPraxem,
  createRuntime,
  defineApp,
  definePlugin,
  type Guard,
  memoryStorage,
  silentSink,
  type StandardSchemaV1,
} from '@praxem/core'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createMcpHandler, mcp } from './handler'
import type { McpServerOptions } from './options'
import { errorDescription } from './server'

interface Token {
  userId: string
  scopes: string[]
}

const notes: string[] = []

const notBob: Guard = ({ principal }) => principal.userId !== 'bob'

const plugin = definePlugin({
  id: 'notes',
  actions: (action) => ({
    list: action({
      surfaces: ['ui', 'mcp'],
      effect: 'read',
      describe: 'List the notes.',
      execute: () => [...notes],
    }),
    create: action({
      surfaces: ['ui', 'mcp'],
      describe: 'Add a note.',
      input: z.object({ title: z.string().min(1) }),
      execute: ({ title }) => {
        notes.push(title)
        return { count: notes.length }
      },
    }),
    purge: action({
      surfaces: ['mcp'],
      guards: [notBob],
      describe: 'Delete every note.',
      execute: () => {
        notes.length = 0
        return true
      },
    }),
    // Not offered to MCP.
    rename: action({ input: z.object({ title: z.string() }), execute: () => true }),
  }),
})

const app = defineApp({ plugins: [plugin] })

function runtime() {
  notes.length = 0
  return createRuntime({
    app,
    backplane: createMemoryBackplane(),
    threads: createMemoryThreadStore(),
    idempotency: createMemoryIdempotencyStore(),
    log: silentSink,
  })
}

const RESOURCE = 'https://notes.example/mcp'

/** Tokens are `Bearer <user>:<scope>,<scope>` — the app's business, not the package's. */
const options: McpServerOptions<Token> = {
  name: 'notes',
  authenticate: (request) => {
    const header = request.headers.get('authorization')?.replace(/^Bearer /, '')
    if (!header) return null
    const at = header.indexOf(':')
    const userId = header.slice(0, at)
    const scopes = header.slice(at + 1)
    return {
      principal: { orgId: 'org', userId },
      token: { userId, scopes: scopes.split(',').filter(Boolean) },
    }
  },
  authorize: ({ tool, token }) => {
    const needed = tool.effect === 'read' ? 'notes:read' : 'notes:write'
    return token.scopes.includes(needed)
      ? 'allow'
      : { reauthorize: ['notes:read', 'notes:write'], message: 'Approve editing notes' }
  },
  resource: { url: RESOURCE, authorizationServers: ['https://auth.example'] },
  learn: { notes: { summary: 'What a note is.', text: 'A note has a title.' } },
}

function setup(overrides: Partial<McpServerOptions<Token>> = {}) {
  const rt = runtime()
  const mcp = createMcpHandler({ runtime: rt }, { ...options, ...overrides })

  async function connect(token: string) {
    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set('authorization', `Bearer ${token}`)
      return mcp.fetch(request)
    }
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { fetch }))
    return async (command: string) => {
      const result = await client.callTool({ name: 'exec', arguments: { command } })
      const text = Array.isArray(result.content)
        ? result.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
        : ''
      return { text, isError: result.isError === true }
    }
  }

  return { mcp, connect }
}

describe('@praxem/mcp', () => {
  it('sends a request without a token to sign in, and serves where', async () => {
    const { mcp } = setup()
    const response = await mcp.fetch(new Request(RESOURCE, { method: 'POST', body: '{}' }))
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://notes.example/.well-known/oauth-protected-resource/mcp"',
    )

    expect(mcp.metadataPath).toBe('/.well-known/oauth-protected-resource/mcp')
    expect(await mcp.metadata().json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: ['https://auth.example'],
    })
  })

  it('offers one tool', async () => {
    const { mcp } = setup()
    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set('authorization', 'Bearer ann:notes:read')
      return mcp.fetch(request)
    }
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { fetch }))
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toEqual(['exec'])
    expect(tools[0]?.description).toContain('learn')
  })

  it('finds only the actions exposed to MCP that the guards admit', async () => {
    const { connect } = setup()
    const ann = await connect('ann:notes:read')
    const listed = (await ann('search')).text
    expect(listed).toContain('notes.list (read)')
    expect(listed).toContain('notes.create (mutate)')
    expect(listed).toContain('notes.purge')
    expect(listed).not.toContain('notes.rename')

    const bob = await connect('bob:notes:read')
    expect((await bob('search')).text).not.toContain('notes.purge')
    expect(await bob('call notes.purge')).toMatchObject({ isError: true })
    expect(await ann('call notes.rename {"title": "x"}')).toMatchObject({
      isError: true,
      text: expect.stringContaining('No tool named'),
    })
  })

  it('shows a tool’s input as JSON Schema', async () => {
    const { connect } = setup()
    const exec = await connect('ann:notes:read')
    const { text } = await exec('info notes.create')
    expect(text).toContain('Add a note.')
    expect(text).toContain('"title"')
    expect(text).toContain('"required"')
    expect((await exec('info notes.list')).text).toContain('Takes no input')
  })

  it('calls through invoke, and reports what invoke refuses', async () => {
    const { connect } = setup()
    const exec = await connect('ann:notes:read,notes:write')
    expect(await exec('call notes.create {"title": "Brief"}')).toMatchObject({
      isError: false,
      text: expect.stringContaining('"count": 1'),
    })
    expect(notes).toEqual(['Brief'])
    expect((await exec('call notes__list')).text).toContain('Brief')
    expect(await exec('call notes.create {"title": ""}')).toMatchObject({
      isError: true,
      text: expect.stringContaining('validation_failed'),
    })
  })

  it('asks the client to approve more when the app says the token is not enough', async () => {
    const { connect } = setup()
    const readOnly = await connect('ann:notes:read')
    expect((await readOnly('call notes.list')).isError).toBe(false)
    await expect(readOnly('call notes.create {"title": "x"}')).rejects.toThrow(
      /notes:read notes:write/,
    )
    expect(notes).toEqual([])

    const approved = await connect('ann:notes:read,notes:write')
    expect((await approved('call notes.create {"title": "x"}')).isError).toBe(false)
  })

  it('keeps a reauthorize message to what a WWW-Authenticate header may carry', () => {
    expect(errorDescription('Say "yes" \\ to café [now] ~')).toBe('Say yes  to caf [now] ~')
    expect(errorDescription('"\\é')).toBeUndefined()
  })

  it('runs a retried call once under its key', async () => {
    const { connect } = setup()
    const exec = await connect('ann:notes:read,notes:write')
    await exec('call --key k1 notes.create {"title": "Once"}')
    await exec('call --key k1 notes.create {"title": "Once"}')
    expect(notes).toEqual(['Once'])
  })

  it('teaches the app’s topics', async () => {
    const { connect } = setup()
    const exec = await connect('ann:notes:read')
    expect((await exec('learn notes')).text).toContain('A note has a title.')
    expect((await exec('learn')).text).toContain('notes — What a note is.')
  })

  it('refuses at startup an exposed action whose input cannot describe itself', () => {
    const opaque: StandardSchemaV1<{ title: string }> = {
      '~standard': {
        version: 1,
        vendor: 'opaque',
        validate: () => ({ value: { title: '' } }),
      },
    }
    const blind = defineApp({
      plugins: [
        definePlugin({
          id: 'blind',
          actions: (action) => ({
            write: action({ surfaces: ['mcp'], input: opaque, execute: () => true }),
          }),
        }),
      ],
    })
    const rt = createRuntime({
      app: blind,
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })
    expect(() => createMcpHandler({ runtime: rt }, options)).toThrow(/blind\.write/)
    expect(() =>
      createMcpHandler({ runtime: rt }, { ...options, toJsonSchema: () => ({ type: 'object' }) }),
    ).not.toThrow()
  })

  it('is served by createPraxem under its prefix, metadata and all', async () => {
    notes.length = 0
    const praxem = createPraxem({
      app,
      storage: memoryStorage(),
      log: silentSink,
      singleton: false,
      mcp: mcp({
        ...options,
        resource: {
          url: 'https://notes.example/api/mcp',
          authorizationServers: ['https://auth.example'],
        },
      }),
    })
    const unsigned = await praxem.handler(
      new Request('https://notes.example/api/mcp', { method: 'POST', body: '{}' }),
    )
    expect(unsigned.status).toBe(401)
    const metadata = await praxem.handler(
      new Request('https://notes.example/.well-known/oauth-protected-resource/api/mcp'),
    )
    expect(await metadata.json()).toMatchObject({ resource: 'https://notes.example/api/mcp' })

    const fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      request.headers.set('authorization', 'Bearer ann:notes:read')
      return praxem.handler(request)
    }
    const client = new Client({ name: 'test', version: '0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('https://notes.example/api/mcp'), { fetch }),
    )
    const result = await client.callTool({ name: 'exec', arguments: { command: 'search' } })
    expect(JSON.stringify(result.content)).toContain('notes.list (read)')
    await praxem.close()
  })
})
