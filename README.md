# ai-runtime-framework

An AI-first application framework — like tRPC or GraphQL, but the schema is designed for
models as much as for humans. You define **actions** once; the UI calls them type-safely,
and a model can discover and call the same actions through the same manifest.

## Workspace

| Path             | Package             | What it is                                         |
| ---------------- | ------------------- | -------------------------------------------------- |
| `packages/core`  | `@ai-runtime/core`  | Runtime: actions, dispatch, manifest, transports   |
| `packages/react` | `@ai-runtime/react` | React provider + hooks                             |
| `apps/taskstack` | `taskstack`         | First app on the framework (Next.js 15 App Router) |

## Commands

```bash
pnpm install
pnpm dev        # all packages in watch mode + taskstack on :3000
pnpm build
pnpm test
pnpm typecheck
```

## Current shape (provisional)

The API below is a **placeholder seam** so the workspace builds end to end. The real design
replaces it — the three primitives (action / runtime / client) are what it plugs into.

```ts
// server
const action = actionsFor<Ctx>()

export const runtime = createRuntime({
  createContext: () => ({ store }),
  actions: {
    addTask: action({
      describe: 'Add a new task to the stack.', // the model reads this
      input: z.object({ title: z.string().min(1) }), // any Standard Schema validator
      handler: ({ input, context }) => context.ctx.store.add(input.title),
    }),
  },
})

// one HTTP endpoint for the whole app
export const GET = (req: Request) => runtime.handleRequest(req) // -> action manifest
export const POST = (req: Request) => runtime.handleRequest(req) // -> { result } | { error }
```

```tsx
// client
const addTask = useAction<TaskStackActions, 'addTask'>('addTask')
await addTask.run({ title: 'ship it' })
```

Every action carries `describe` (natural language, required) and `readonly` (may a model
call it unattended?), and every call carries a `caller` — `{ type: 'user' }` or
`{ type: 'model' }`. Those three fields are what make the surface AI-first rather than a
plain RPC layer.

## Not built yet

JSON Schema emission for tool definitions, streaming, caching/invalidation in
`useActionValue`, auth/middleware, confirmation flow for non-readonly model calls.
