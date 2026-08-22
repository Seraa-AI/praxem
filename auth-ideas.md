Yes. I would make this another explicit Noda invariant:

> **Noda is authentication-aware, but authentication-agnostic.**

The host application authenticates the user. Noda only receives the resulting identity/auth state and gives plugins/actions a standard way to inspect it.

So Noda should **not** own:

```text
login
logout
sessions
cookies
JWT issuance
OAuth
passwords
Clerk/Auth0/Better Auth/etc.
```

It should only understand something like:

```ts
type Principal = {
  id: string;
  kind: "user" | "service" | "anonymous";
};
```

Potentially plus application-defined claims.

## 1. Todo app with Better Auth, Clerk, custom auth — Noda doesn't care

Suppose the TanStack Start application uses its own auth library:

```ts
async function getAuthState(request: Request) {
  const session = await auth.api.getSession({
    headers: request.headers,
  });

  if (!session) {
    return {
      principal: {
        kind: "anonymous" as const,
        id: "anonymous",
      },
      authenticated: false,
    };
  }

  return {
    principal: {
      kind: "user" as const,
      id: session.user.id,
    },
    authenticated: true,
    session,
  };
}
```

That's application code.

Noda shouldn't import `auth`.

---

# 2. The host hands auth state to Noda

When creating the runtime:

```ts
const runtime = createRuntime({
  app,

  async context({ request }) {
    const authState = await getAuthState(request);

    return {
      principal: authState.principal,

      auth: {
        authenticated: authState.authenticated,
      },
    };
  },
});
```

Or perhaps more generically:

```ts
const runtime = createRuntime({
  app,

  async createHostContext({ request }) {
    return {
      auth: await getAuthState(request),
    };
  },
});
```

Then Noda uses your context-provider system to project whatever actions need.

The important bit is:

```text
Application authenticates request
        ↓
Noda receives resolved state
        ↓
Noda never authenticates credentials itself
```

---

# 3. Auth state should probably be application-defined

I wouldn't make Noda define a giant:

```ts
NodaAuthContext
```

because eventually somebody needs:

```text
roles
organization
tenant
scopes
impersonation
API key identity
service account
guest users
```

Instead have a tiny required identity concept:

```ts
interface Principal {
  id: string;
  kind: string;
}
```

and let the host provide additional context:

```ts
type TodoAuthState = {
  principal: Principal;

  authenticated: boolean;

  user?: {
    id: string;
    email: string;
  };
};
```

Then:

```ts
const authContext =
  defineContextProvider({
    async resolve(_, base) {
      return {
        auth: base.host.auth,
      };
    },
  });
```

An action opts in by composing it.

---

# 4. For the Todo app, creation might require auth

```ts
const createTodoContext = composeActionContext(
  authContext,
);
```

Then:

```ts
const createTodo = defineAction({
  id: "todos.create",

  context: createTodoContext,

  input: CreateTodoSchema,
  output: TodoSchema,

  async execute(input, ctx) {
    if (!ctx.auth.authenticated) {
      throw new ForbiddenError(
        "Authentication required",
      );
    }

    return ctx.store.todos.create({
      ...input,
      ownerId: ctx.auth.principal.id,
    });
  },
});
```

The auth provider came from the application.

Noda only transported the resulting state.

---

# 5. But we can make checking auth less repetitive

This is where Noda can help without owning authentication.

For example, provide a generic assertion helper:

```ts
const authenticated =
  defineContextGuard({
    from: authContext,

    check(ctx) {
      if (!ctx.auth.authenticated) {
        throw new UnauthorizedError();
      }

      return {
        principal: ctx.auth.principal,
      };
    },
  });
```

Then:

```ts
const createTodo = defineAction({
  context: composeActionContext(
    authenticated,
  ),

  async execute(input, ctx) {
    ctx.principal.id;
  },
});
```

But I would be careful here.

We previously rejected duplicating dependencies as metadata like:

```ts
requires: ["auth"]
```

Same reasoning applies.

Prefer composition:

```ts
context: authenticatedContext()
```

over:

```ts
auth: "required"
```

The type system should prove it.

---

# 6. Anonymous actions should work naturally

For example:

```ts
const listPublicTodos = defineAction({
  id: "todos.public",

  async execute(input, ctx) {
    // no auth context requested
  },
});
```

No:

```text
authRequired: false
```

needed.

The action simply doesn't depend on auth.

That's consistent with the rest of Noda.

---

# 7. Authorization is also not authentication

This distinction matters.

The application determines:

> Who are you?

The Todo domain determines:

> Can you modify this Todo?

So:

```ts
const deleteTodo = defineAction({
  context: authenticatedContext,

  async execute(input, ctx) {
    const todo =
      await ctx.store.todos.get(input.todo.id);

    if (todo.ownerId !== ctx.principal.id) {
      throw new ForbiddenError();
    }

    await ctx.store.todos.delete(todo.id);

    return { deleted: true };
  },
});
```

Noda doesn't need a generic RBAC system for this.

Domain plugins should be allowed to enforce their own invariants.

You could later provide optional policy helpers, but not an auth framework.

---

# 8. WebSocket authentication is the interesting case

The Todo app has:

```text
HTTP
+
persistent WebSocket
```

The host application still authenticates the socket handshake.

Conceptually:

```ts
server.on("upgrade", async (request, socket, head) => {
  const auth =
    await getAuthState(toWebRequest(request));

  if (!auth.authenticated) {
    // application decides whether anonymous
    // sockets are permitted
  }

  nodaWebSocket.accept({
    request,
    socket,
    hostContext: {
      auth,
    },
  });
});
```

Noda doesn't inspect the cookie itself.

It receives:

```text
principal = user_123
```

from the host.

Then that principal is bound to the socket session.

```text
WebSocket session
     │
     └── principal user_123
```

Every:

```text
thread.join
thread.send
resource.subscribe
```

runs under that principal.

---

# 9. Don't trust identity from client frames

Obviously avoid:

```json
{
  "type": "thread.send",
  "userId": "user_123"
}
```

and then treating `userId` as authoritative.

Identity comes from:

```text
authenticated connection
```

not payload.

Frame:

```json
{
  "type": "thread.send",
  "threadId": "thread_456",
  "message": {}
}
```

Noda internally already knows:

```text
session.principal = user_123
```

That also makes plugins much safer.

---

# 10. Socket auth may expire

This is one area where Noda needs lifecycle hooks without becoming an auth provider.

Suppose the application's session expires.

Noda should let the host expose something like:

```ts
interface AuthStateResolver<AuthState> {
  resolve(request: Request): Promise<AuthState>;

  isValid?(state: AuthState): boolean;
}
```

But perhaps even that is too opinionated.

Simpler:

```ts
createWebSocketAdapter({
  async createSession(request) {
    const auth = await appAuth(request);

    return {
      principal: auth.principal,
      host: { auth },
    };
  },

  async validateSession(session) {
    return appStillConsidersSessionValid(
      session.host.auth,
    );
  },
});
```

The application decides when/how to revalidate.

Noda just supports session closure/rejection.

---

# 11. Topics need authorization too

Suppose:

```text
resource/todo/123
```

exists.

A user should not be able to simply send:

```json
{
  "type": "topic.join",
  "topic": "resource/todo/123"
}
```

and receive it.

The resource/plugin should provide an access check:

```ts
const TodoResource =
  defineResource({
    type: "todo",
    schema: TodoSchema,

    async canRead(ref, ctx) {
      const todo =
        await ctx.store.todos.get(ref.id);

      return (
        todo.ownerId === ctx.principal.id
      );
    },
  });
```

Noda runs this whenever a session subscribes.

Again:

```text
Auth provider
determines principal

Todo plugin
determines whether principal may read Todo

Noda
enforces that check at transport boundaries
```

That's the right division.

---

# 12. Same check should protect HTTP and WebSocket

This is particularly important.

Avoid:

```text
GET /todos/123
→ authorized

WebSocket subscribe resource/todo/123
→ forgot authorization
```

Noda's resource runtime should expose one domain authorization path:

```ts
await runtime.resources.read(
  {
    type: "todo",
    id: "123",
  },
  context,
);
```

and:

```ts
await runtime.resources.subscribe(
  {
    type: "todo",
    id: "123",
  },
  context,
);
```

both run:

```ts
TodoResource.canRead(...)
```

Same invariant.

---

# 13. Thread authorization works similarly

Thread might declare:

```ts
async function canAccessThread(
  thread: Thread,
  principal: Principal,
) {
  return thread.ownerId === principal.id;
}
```

When:

```text
thread.join
```

happens:

```text
WebSocket principal
       ↓
Thread runtime
       ↓
canAccessThread
       ↓
join / reject
```

Same for:

```text
thread.send
thread.stop
```

Potentially with different permissions:

```ts
canViewThread()
canParticipateInThread()
canManageThread()
```

which fits particularly well once threads become collaboration surfaces.

---

# 14. Client auth should also remain outside Noda

Suppose the app uses cookies.

Then:

```ts
const client = createClient<App>({
  http: httpTransport({
    baseUrl: "/api",
    credentials: "include",
  }),

  realtime: websocketTransport({
    url: "/_noda",
  }),
});
```

Browser cookies handle auth.

Noda doesn't need:

```ts
client.login(...)
client.logout(...)
client.getSession(...)
```

If somebody uses bearer tokens:

```ts
const client = createClient<App>({
  http: httpTransport({
    headers: () => ({
      Authorization:
        `Bearer ${auth.getToken()}`,
    }),
  }),

  realtime: websocketTransport({
    connect: async () => ({
      token: await auth.getToken(),
    }),
  }),
});
```

Again, the auth implementation is external.

---

# 15. Noda can expose auth-aware connection state

This is probably the part you were referring to with:

> provide way to check for the auth state

For example:

```ts
const client =
  createClient<App, TodoSession>({
    ...
  });
```

and:

```ts
client.session.current
```

could contain server-projected, safe session info:

```ts
{
  authenticated: true,
  principal: {
    id: "user_123",
    kind: "user",
  },
}
```

React:

```ts
const session = useNodaSession();
```

Then:

```tsx
if (!session.authenticated) {
  return <SignInPrompt />;
}
```

But **Noda did not create that session**.

It merely exposes the session state the host application chose to attach to the Noda connection.

Maybe call this `connectionContext` or `sessionState`, rather than `auth`, to avoid implying ownership.

---

# 16. Better still: host-defined session schema

This is very Noda-ish.

Application:

```ts
const TodoSessionSchema = z.object({
  authenticated: z.boolean(),

  user: z.object({
    id: z.string(),
    name: z.string(),
  }).optional(),
});
```

Runtime:

```ts
const runtime = createRuntime({
  app,

  session: {
    schema: TodoSessionSchema,

    async resolve(request) {
      const session =
        await auth.getSession(request);

      return session
        ? {
            authenticated: true,
            user: {
              id: session.user.id,
              name: session.user.name,
            },
          }
        : {
            authenticated: false,
          };
    },
  },
});
```

Then client gets:

```ts
client.session
```

fully inferred:

```ts
{
  authenticated: boolean;
  user?: {
    id: string;
    name: string;
  };
}
```

That's a very strong design.

Noda provides:

```text
session transport
schema validation
client inference
session changes
```

but not:

```text
authentication
```

---

# 17. Todo app example end-to-end

App uses some arbitrary auth library:

```ts
async function resolveSession(
  request: Request,
) {
  const authSession =
    await myAuth.getSession(request);

  if (!authSession) {
    return {
      authenticated: false as const,
    };
  }

  return {
    authenticated: true as const,

    user: {
      id: authSession.user.id,
      name: authSession.user.name,
    },
  };
}
```

Noda:

```ts
const app = defineApp({
  session: {
    schema: TodoSessionSchema,
    resolve: resolveSession,
  },

  plugins: [todos],
});
```

Todo action:

```ts
const authContext =
  defineContextProvider({
    async resolve(_, base) {
      if (!base.session.authenticated) {
        throw new UnauthorizedError();
      }

      return {
        user: base.session.user,
      };
    },
  });
```

Create:

```ts
defineAction({
  context: authContext,

  async execute(input, ctx) {
    return ctx.store.todos.create({
      ...input,
      ownerId: ctx.user.id,
    });
  },
});
```

Resource subscription:

```ts
defineResource({
  type: "todo",

  async canRead(todo, ctx) {
    return (
      ctx.session.authenticated &&
      todo.ownerId === ctx.session.user.id
    );
  },
});
```

Client:

```tsx
const session = useNodaSession();

if (!session.authenticated) {
  return <LoginPage />;
}
```

The login itself might be:

```tsx
<a href="/auth/login">
  Sign in
</a>
```

Noda has nothing to do with it.

---

## I would document the boundary with this sentence

> **Your authentication system establishes identity. Your plugins define authorization. Noda carries and enforces that identity across actions, threads, topics, resources, and transports.**

That gives Noda something genuinely useful to do without turning it into yet another auth framework.

And it fits the broader philosophy we're establishing: **Noda should own the difficult coordination layer, while letting developers choose the specialized tools on either side of it.**
