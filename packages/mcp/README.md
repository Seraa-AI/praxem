# @praxem/mcp

A remote MCP server for a Praxem app: one `exec` tool over the actions whose `surfaces` include
`'mcp'`, called as the person who connected the client.

```bash
pnpm add @praxem/mcp
```

```ts
import { createPraxem } from '@praxem/core'
import { mcp } from '@praxem/mcp'

const praxem = createPraxem({
  app,
  mcp: mcp({
    name: 'notes',
    authenticate: async (request) => /* { principal, token } or null */,
    authorize: ({ tool, token }) => /* 'allow' or { reauthorize: [...scopes] } */,
    resource: { url: 'https://app.example/api/mcp', authorizationServers: ['https://auth.example'] },
  }),
})

// served by praxem.handler at /api/mcp, wherever Praxem is mounted
```

Authentication and scopes stay in the app; the package serves the protocol around them. See the
[MCP guide](https://github.com/Seraa-AI/praxem/blob/main/apps/docs/content/docs/mcp.mdx).
