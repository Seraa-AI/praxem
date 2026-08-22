Noda Auth & Session Design

Status

Working design note for the Noda runtime.

This document captures the current direction for authentication, session handling, identity propagation, and authorization inside Noda.

The goal is to make authentication fully developer-controlled while still making identity and session state available consistently across Noda plugins, actions, threads, topics, HTTP requests, and WebSocket sessions.

Core Principle

Authentication is a plugin concern. Session persistence is a host concern. Noda connects the two.

Noda should not implement an authentication system.

It should not own:

login providers

passwords

OAuth

passkeys

magic links

MFA

cookies

JWT issuance

session storage

logout behavior

user databases

Clerk

Better Auth

Auth0

custom enterprise identity systems

Instead, Noda provides the primitives required for a developer to build or integrate authentication as a normal plugin.

The host framework remains responsible for binding that authentication state to its native session mechanism.

Design Goals

The design should satisfy the following invariants.

1. Auth is optional

A Noda application must work without installing or defining an authentication plugin.

Anonymous applications should remain valid.

2. Auth is not special domain logic

An authentication plugin should use the same primitives as any other Noda plugin:

resources

actions

parts

context

topics

stores

There should not be a separate "Noda auth framework."

3. The host owns session persistence

TanStack Start, Next.js, Hono, Fastify, plain Node, or any other host may persist sessions differently.

Noda should not care.

4. Session state is available during plugin execution

Once the host has resolved a session, Noda should make that session available inside the plugin execution world.

Actions should be able to access:

ctx.session.current
ctx.principal

without knowing how the session was stored.

5. Identity never comes from client payloads

The authenticated actor must come from the bound connection/request session.

Clients must not be able to impersonate another user by sending:

{
  "userId": "someone-else"
}

6. Authorization remains a domain concern

Authentication answers:

Who are you?

A plugin answers:

Are you allowed to do this?

Noda should provide common enforcement points without attempting to invent one universal authorization model.

High-Level Architecture

                     Noda Application
                            │
                     Session Contract
                            │
             ┌──────────────┴──────────────┐
             │                             │
         Auth Plugin                   Todo Plugin
      login / logout / user        create / execute / delete
             │                             │
             └──────────────┬──────────────┘
                            │
                    Execution Context
                     session/principal
                            │
                            ▼
                     Session Binding
                            │
          ┌─────────────────┼─────────────────┐
          ▼                 ▼                 ▼
     TanStack Start      Next.js            Hono
        cookies           cookies           custom

The auth plugin owns identity behavior.

The session binding owns persistence.

Noda owns propagation and enforcement across its runtime.

Auth as a Plugin

A developer may define an auth plugin like any other plugin.

export const authPlugin = definePlugin({
  id: "auth",

  resources: {
    user: defineResource({
      schema: UserSchema,
      key: "id",
    }),

    session: defineResource({
      schema: SessionSchema,
      key: "id",
    }),
  },

  actions: {
    signIn,
    signOut,
    register,
    refreshSession,
  },
});

The developer decides how those actions are implemented.

Examples:

Password authentication
OAuth
Passkeys
Magic links
Clerk
Better Auth
Auth0
Enterprise SSO
Custom identity service

Noda does not need to know which approach is used.

Session Contract

Noda should provide a portable session contract.

A possible shape:

const session = defineSession({
  schema: z.object({
    userId: z.string(),
    organizationId: z.string().optional(),
  }),

  principal(value) {
    if (!value) return null;

    return {
      kind: "user",
      id: value.userId,
    };
  },
});

The session schema is application-defined.

This is important because different applications may need completely different session state.

For example:

type Session = {
  userId: string;
};

or:

type Session = {
  userId: string;
  organizationId: string;
  roles: string[];
};

or:

type Session = {
  serviceAccountId: string;
  scopes: string[];
};

Noda should not force one session shape.

Principal

Noda may normalize the current actor into a small common representation.

interface Principal {
  id: string;
  kind: string;
}

For example:

{
  id: "user_123",
  kind: "user"
}

or:

{
  id: "service_456",
  kind: "service"
}

The principal is derived from the session.

Session
   ↓
principal()
   ↓
Principal

This gives Noda a common actor identity for:

action execution

resource checks

thread access

topic subscription

audit logs

tracing

cross-plugin invocation

while still allowing plugins to inspect richer session state when necessary.

Session Binding

The session contract does not decide how sessions are persisted.

The host framework provides a binding.

Conceptually:

interface SessionBinding<TSession> {
  read(request: Request): Promise<TSession | null>;

  write(
    response: Response,
    session: TSession,
  ): Promise<Response>;

  clear(
    response: Response,
  ): Promise<Response>;
}

The exact API may change during implementation.

The important invariant is:

A Noda session is portable. Its binding to the host runtime is not.

TanStack Start Example

Suppose the Todo application uses TanStack Start and cookie sessions.

The application could define:

const sessionBinding = defineSessionBinding({
  async read(request) {
    return readTodoSessionCookie(request);
  },

  async write(response, session) {
    return setTodoSessionCookie(response, session);
  },

  async clear(response) {
    return clearTodoSessionCookie(response);
  },
});

Then:

export const app = defineApp({
  session: TodoSession,

  plugins: [
    authPlugin,
    todosPlugin,
  ],
});

And the host connects the session contract to TanStack Start:

serveNoda(app, {
  session: sessionBinding,
});

The same plugins should be able to run under another host with a different binding.

SessionPort

Inside execution, actions should not manipulate cookies or framework responses directly.

Instead, Noda should expose a narrow session facility.

interface SessionPort<TSession> {
  readonly current: TSession | null;

  set(session: TSession): Promise<void>;

  clear(): Promise<void>;
}

An auth action could then do:

const signIn = defineAction({
  id: "auth.signIn",

  input: z.object({
    email: z.string().email(),
    password: z.string(),
  }),

  output: z.object({
    user: UserSchema,
  }),

  async execute(input, ctx) {
    const user = await authenticateUser(input);

    if (!user) {
      throw new InvalidCredentialsError();
    }

    const session = await createSession(user);

    await ctx.session.set(session);

    return { user };
  },
});

The action knows nothing about:

cookies
headers
TanStack Start
Next.js
JWTs
Redis session storage

It only knows the portable session contract.

Execution Context

The current session should be available throughout Noda's plugin execution environment.

Conceptually:

interface BaseActionContext<
  TStore,
  TSession
> {
  store: TStore;

  session: SessionPort<TSession>;

  principal: Principal | null;

  invoke: ActionInvoker;

  signal: AbortSignal;

  logger: Logger;
}

The exact base context should remain small.

Plugin-specific facilities continue to be introduced through context composition.

The important part is that current session/principal information can be propagated consistently.

Todo Plugin Example

The Todo plugin should not know how users authenticate.

It only uses the resolved actor.

const createTodo = defineAction({
  id: "todos.create",

  input: CreateTodoInput,
  output: TodoSchema,

  async execute(input, ctx) {
    if (!ctx.principal) {
      throw new UnauthorizedError();
    }

    return ctx.store.todos.create({
      ...input,
      ownerId: ctx.principal.id,
    });
  },
});

The plugin can also inspect application-specific session data when required.

if (!ctx.session.current) {
  throw new UnauthorizedError();
}

const organizationId =
  ctx.session.current.organizationId;

Authentication vs Authorization

These must remain separate concepts.

Authentication

Establishes identity.

credentials
   ↓
Auth Plugin
   ↓
Session
   ↓
Principal

Authorization

Determines whether that principal can perform an operation.

Principal
   +
Resource / Action / Thread
   ↓
Plugin/domain policy
   ↓
allow / deny

For example:

const deleteTodo = defineAction({
  id: "todos.delete",

  async execute(input, ctx) {
    if (!ctx.principal) {
      throw new UnauthorizedError();
    }

    const todo =
      await ctx.store.todos.get(input.todo.id);

    if (todo.ownerId !== ctx.principal.id) {
      throw new ForbiddenError();
    }

    await ctx.store.todos.delete(todo.id);

    return {
      deleted: true,
    };
  },
});

Noda may provide helpers for common checks later, but those helpers must not become a mandatory RBAC framework.

Resource Authorization

Resource subscriptions must respect the same domain authorization rules as ordinary reads.

Example:

const TodoResource = defineResource({
  type: "todo",

  schema: TodoSchema,

  key: "id",

  async canRead(todo, ctx) {
    return (
      ctx.principal !== null &&
      todo.ownerId === ctx.principal.id
    );
  },
});

When a client requests:

resource/todo/123

Noda must not simply join the topic.

It should resolve the resource and run the access check.

topic.join resource/todo/123
           ↓
resolve Principal from session
           ↓
TodoResource.canRead(...)
           ↓
allow / reject

This prevents resource IDs from becoming authorization bypasses.

Thread Authorization

Threads should follow the same rule.

A plugin/application may eventually define:

canViewThread(principal, thread)
canParticipateInThread(principal, thread)
canManageThread(principal, thread)

Then:

thread.join
→ canViewThread

thread.send
→ canParticipateInThread

thread.stop / administration
→ canManageThread

The exact permission API is not settled.

The invariant is:

HTTP access and realtime access must use the same authorization semantics.

WebSocket Session Binding

WebSocket connections are long-lived, so authentication must be resolved at connection establishment.

HTTP Upgrade Request
       ↓
host session binding
       ↓
Session
       ↓
Principal
       ↓
Noda WebSocket Session

Conceptually:

server.on("upgrade", async (
  request,
  socket,
  head,
) => {
  const session =
    await sessionBinding.read(
      toWebRequest(request),
    );

  noda.acceptSocket({
    socket,
    session,
  });
});

Every frame on that connection executes under the bound session.

For example:

thread.join
thread.send
thread.stop
resource.subscribe
topic.join

all inherit the same principal.

Never Trust Client-Supplied Identity

This must be a hard protocol invariant.

Do not accept:

{
  "type": "thread.send",
  "threadId": "thread_1",
  "userId": "user_123"
}

as authoritative identity.

Instead:

{
  "type": "thread.send",
  "threadId": "thread_1",
  "message": {}
}

The runtime already knows:

connection.principal = user_123

Identity always comes from the bound session.

Session Lifecycle

Long-lived WebSocket sessions create additional questions.

Examples:

the user logs out in another tab

a session expires

roles change

organization membership changes

credentials are revoked

Noda should support session revalidation without defining the policy itself.

A possible host hook:

createWebSocketAdapter({
  async createSession(request) {
    return sessionBinding.read(request);
  },

  async validateSession(session) {
    return appStillConsidersSessionValid(
      session,
    );
  },
});

The exact mechanism is open for exploration.

Possible strategies:

validate on every sensitive action
periodic session refresh
session.updated topic
connection invalidation
host-controlled socket close

Noda should provide lifecycle hooks rather than own expiration semantics.

Session Projection to the Client

The application may want safe session information available client-side.

For example:

const PublicSessionSchema = z.object({
  authenticated: z.boolean(),

  user: z.object({
    id: z.string(),
    name: z.string(),
  }).optional(),
});

Noda could expose:

client.session.current

or React:

const session = useNodaSession();

This should contain only the server-approved public session projection.

It should never expose arbitrary private server session state automatically.

Session Updates

When an auth action calls:

await ctx.session.set(session);

Noda may project a safe updated session state to the active client.

Conceptually:

auth.signIn
    ↓
ctx.session.set(...)
    ↓
SessionBinding.write(...)
    ↓
session projection
    ↓
WebSocket
    ↓
client.session.current

Similarly:

auth.signOut
    ↓
ctx.session.clear()
    ↓
client session becomes anonymous

This could provide a framework-level session/current projection without making session a generic Resource.

Session State vs Session Resource

These concepts should remain distinct.

Current Noda Session

Infrastructure state bound to the active request/connection.

ctx.session.current

Session Resource

Optional domain record owned by an auth plugin.

For example:

auth.resources.session

An application may choose to persist session records as resources, but Noda should not require that.

Auth and Threads

Because auth is a plugin, it can participate in Noda's thread/part model.

For example:

USER
Sign me in

ASSISTANT
[auth.login-form]

USER
[auth.credentials]

ASSISTANT
[auth.signed-in]

The auth plugin may define:

parts: {
  loginForm: definePart(...),
  credentials: definePart(...),
  signedIn: definePart(...),
}

This could support richer flows such as:

OAuth confirmation
MFA
Passkey challenge
Account selection
Organization selection
Permission escalation

Noda does not implement those flows.

It gives them the same typed interaction surface as every other plugin.

Todo App Example

The Todo reference application could define:

const TodoSession = defineSession({
  schema: z.object({
    userId: z.string(),
  }),

  principal(session) {
    if (!session) return null;

    return {
      kind: "user",
      id: session.userId,
    };
  },
});

Application:

export const app = defineApp({
  session: TodoSession,

  plugins: [
    authPlugin,
    todosPlugin,
  ],
});

TanStack Start host:

serveNoda(app, {
  session: tanstackSessionBinding({
    read: readTodoCookie,
    write: setTodoCookie,
    clear: clearTodoCookie,
  }),
});

Login action:

const signIn = defineAction({
  id: "auth.signIn",

  input: SignInInput,
  output: z.object({
    user: UserSchema,
  }),

  async execute(input, ctx) {
    const user =
      await verifyCredentials(input);

    const session = {
      userId: user.id,
    };

    await ctx.session.set(session);

    return { user };
  },
});

Todo action:

const createTodo = defineAction({
  id: "todos.create",

  input: CreateTodoInput,
  output: TodoSchema,

  async execute(input, ctx) {
    if (!ctx.principal) {
      throw new UnauthorizedError();
    }

    return ctx.store.todos.create({
      ...input,
      ownerId: ctx.principal.id,
    });
  },
});

The Todo plugin does not import the auth plugin.

Both simply participate in the same execution environment.

Desired Developer Experience

A developer should be able to choose:

Better Auth
Clerk
Auth0
custom password auth
enterprise SSO
passkeys
anything else

and implement or wrap it inside a Noda plugin.

The Noda runtime only needs the resulting session contract and host binding.

Conceptually:

Authentication implementation
         ↓
Auth Plugin
         ↓
SessionPort
         ↓
Noda Execution Context
         ↓
All Plugins

What Noda Provides

Noda should provide:

session contract definition

runtime session validation

principal derivation

session propagation across action execution

session propagation across nested ctx.invoke

session binding hooks for host adapters

WebSocket connection session binding

safe session projection to clients

resource/thread/topic authorization enforcement points

typed session access in plugin execution

session lifecycle hooks

protocol-level prevention of client identity spoofing

What Noda Does Not Provide

Noda should not provide:

password hashing

credential verification

OAuth providers

login screens

token issuance

account recovery

passkey implementation

MFA implementation

user persistence

identity-provider SDKs

RBAC policy language

session storage implementation

Those belong to plugins, applications, or third-party libraries.

Key Invariants

Invariant 1

Authentication is implemented by the application or an auth plugin, never by Noda core.

Invariant 2

The host binding controls how session state is persisted and recovered.

Invariant 3

Noda makes the resolved session and principal available throughout plugin execution.

Invariant 4

Client payloads never establish identity.

Invariant 5

Nested action invocation preserves the caller's principal and session unless an explicitly designed security boundary says otherwise.

Invariant 6

Resource, thread, and topic authorization applies equally across HTTP and realtime transports.

Invariant 7

Session state may be projected to clients, but only through an explicitly declared safe schema.

Open Questions

These should be explored during implementation rather than prematurely fixed.

1. Is SessionPort part of base context?

Possible:

ctx.session

for every action.

Alternative:

sessionContext()

as a composed context provider.

The first is more convenient and reflects the fact that session is runtime identity infrastructure.

The second preserves Noda's "context is composed" philosophy more strictly.

2. Should Principal always exist?

Possibilities:

Principal | null

or:

{
  kind: "anonymous",
  id: ...
}

The Todo spike should test which model produces cleaner authorization code.

3. How should WebSocket session revalidation work?

Candidates:

per action

periodic

explicit session-version invalidation

application hook

a combination

4. Should session mutation be allowed from any plugin?

Possible default:

Only plugins explicitly given SessionPort mutation access can call set/clear.

Other plugins may receive read-only session access.

This may fit Noda's composed-context model better.

5. How are session writes returned over HTTP?

A SessionBinding.write() may need to mutate response headers.

The runtime must support this without coupling actions to HTTP responses.

This needs a clean commit/lifecycle mechanism.

6. How should session changes affect active WebSocket connections?

For example:

signIn over HTTP
→ existing anonymous WebSocket should become authenticated?

Potential options:

reconnect socket

session refresh protocol frame

host-triggered rebind

explicitly unsupported in v1

The simplest safe v1 may be reconnect-after-session-change.

7. Should auth plugins be able to expose reusable authorization contexts?

Example:

export const authenticated =
  authPlugin.contexts.authenticated;

Then:

defineAction({
  context: authenticated,
  ...
});

This could provide excellent plugin composition without introducing requires: ["auth"] metadata.

First Todo Spike Requirements

The Todo reference app should prove:

Anonymous user can open the application.

Auth plugin can sign a user in.

Auth plugin can bind the resulting session through TanStack Start's host session mechanism.

The current session is available to Todo actions.

todos.create automatically assigns ownerId from ctx.principal.

Another user cannot read or subscribe to the Todo resource.

The WebSocket connection inherits the authenticated session.

thread.join and thread.send execute under the same principal as HTTP requests.

Logout clears the host session.

The client receives the updated safe session projection.

No Todo or auth action imports TanStack Start session APIs.

The same auth and Todo plugins can theoretically run under another host by replacing only the session binding.

Working Position

The current preferred conceptual model is:

Auth Plugin
= identity behavior

Session Contract
= portable application session shape

Session Binding
= host/framework persistence mechanism

SessionPort
= execution-time access/mutation

Principal
= normalized actor identity

Authorization
= plugin/domain policy

Noda
= propagation + enforcement + transport coordination

The design should remain consistent with the broader Noda philosophy:

Noda defines coordination contracts; developers choose the implementations.

For authentication specifically:

The auth plugin owns identity behavior. The host binding owns session persistence. Noda connects the two and carries the resulting identity safely through the application runtime.