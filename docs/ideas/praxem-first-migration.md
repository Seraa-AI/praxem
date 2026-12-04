# First Migration: The Legal Collaboration App

Where the idea was born, and the first real workload Praxem should carry. Recording it because it changes priorities that the other notes set from first principles.

## The application

A legal collaboration product: live multi-user editing over Tiptap, a typed statement editor, and a custom Word-class document editor. Content collaboration already works — it runs on the editor's own CRDT sync.

Everything around the content is ordinary application data, and today it goes through GraphQL: document names, note titles, metadata, statuses, participants, tasks. The queries are small and numerous.

> **With Praxem the encouragement is the same shape: many small queries, actions that return relational data, and a cache that resolves it by identity.**

## Why it is the right first migration

- It is a real workload with real users, which no reference app can substitute for.
- Its pain is exactly Praxem's wedge: realtime state, streamed AI work, human sign-off, and a typed client contract.
- Legal raises the stakes on the parts that are currently weakest, so dogfooding will find the gaps that matter rather than the gaps that are convenient.

## Migration is addition, not replacement

The [adoption strategy](./praxem-adoption-strategy.md) treats incremental adoption as a marketing property. For this app it is the migration mechanism.

Praxem serves one feature. GraphQL serves everything else. Both share one database and one session, for as long as it takes.

If Praxem cannot coexist with this GraphQL API for a quarter, it cannot coexist with anyone's — and that is far cheaper to discover here than at a launch.

**First target:** the feature that is worst in GraphQL _because_ it is realtime or streamed — most likely AI-assisted document review. That is where Praxem is most differentiated, so the comparison is honest. If it does not beat the incumbent there, it will not beat it anywhere.

## GraphQL maps cleanly in three places

| GraphQL                    | Praxem                           |
| -------------------------- | -------------------------------- |
| query                      | HTTP canonical read / collection |
| mutation                   | action, close to 1:1             |
| subscription               | topic + automatic projection     |
| fragment / field selection | **no equivalent — see below**    |
| resolver-graph nesting     | explicit actions or store joins  |

The client-side mental model transfers: Apollo and urql already normalize by type and id, which is what the Praxem entity store does.

## The content/metadata boundary is what makes this work

Field selection has no Praxem equivalent — resource projections are whole snapshots. In a document product that could mean broadcasting a megabyte on every keystroke-adjacent change.

It is not a problem here, for a structural reason worth stating as a rule:

> **The CRDT projects content. Praxem projects everything around it. Neither carries the other's payload.**

Document bodies never enter a Praxem resource. What Praxem owns is small: name, title, metadata, status, participants, comments-as-resources, tasks. Whole-snapshot projection is not just acceptable for records that size — it is simpler and safer than field masks.

This is a modeling discipline, not a free property. The first time someone adds `content: JSONContent` to the document resource, every mutation broadcasts the document to every subscriber, and collection invalidation starts firing on edits. The rule needs to be written into the docs, not assumed.

Consequences to design for:

- **Two realtime systems.** The editor has its own socket, awareness, offline model and persistence; Praxem adds a second. Keeping them separate is fine and probably right, but it means two auth handshakes and two reconnect stories, and the session binding has to satisfy both.
- **Presence stays in the editor.** Awareness already solves it. Praxem topics should not grow a competing presence model.
- **One identity.** The CRDT document id and the Praxem resource id must be the same value or have a stable documented mapping. Two id spaces for one document is a bug factory.
- **Cross-system finality.** "Signed", "filed", or "final" is metadata in Praxem about content in the CRDT, and the two commit independently. A statement must not be markable final while its last paragraph is still syncing. The workable answer is to pin the content version inside the metadata action: the action records the CRDT state vector or update hash it signed, so the record refers to a specific content state rather than to a document in general. Legal needs that anyway for evidentiary reasons.

## What this app needs that Praxem does not have: resource envelopes in action output

"Actions return relational data and the cache handles it" is the request, and it is not true today.

Currently an action response carries `data` plus the ChangeSet, and **only ChangeSet entries normalize**. A read action returning `{ document, notes, collaborators }` normalizes nothing, because a read mutates nothing — which is why `useResource({ load })` had to exist at all.

The [client runtime note](./praxem-client-runtime.md) anticipates this and draws the safety line: _do not normalize arbitrary action output by searching for resource-shaped objects; only explicitly typed resource envelopes or declared output locations are safe._

So the feature is: let an action declare which parts of its output are resources.

```ts
defineAction({
  input: z.object({ document: resourceRef('document') }),
  output: z.object({
    document: resourceOf('document'),
    notes: z.array(resourceOf('note')),
    collaborators: z.array(resourceOf('user')),
  }),
  execute: (input, ctx) => ctx.store.documents.workspace(input.document.id),
})
```

The runtime emits those as versioned envelopes; the client normalizes each into the entity store and returns the caller a hydrated view. One round trip, several resource types, everything live afterwards because each entity is now a cache entry with an identity and a topic.

That is the "small queries plus relational actions" experience, and it is also the answer to GraphQL's nested-resolver ergonomics without a resolver graph. It should be designed alongside resource versions, since envelopes are where versions ride.

## What legal moves onto the critical path

| Concern                            | Why it is not optional here                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authorization on every access path | Matter confidentiality and ethical walls make `topic.join` a privilege decision. Today it checks nothing.                                                                            |
| Audit                              | A replayable thread showing _AI proposed → human approved → action committed_ is evidence, not a feature. The thread log may be the single most valuable component for this product. |
| Schema versioning                  | A suspended approval that a deploy makes unreplayable is a bug in a todo app and an evidentiary hole in a legal one.                                                                 |
| Retention and deletion             | Tombstone retention meets real obligations, not just cache hygiene.                                                                                                                  |
| Approvals as parts                 | A lawyer signing off on an AI action is the archetypal approval part — still entirely undesigned.                                                                                    |

## Guard against dogfood bias

Dogfooding one application produces a framework perfectly shaped for that application and possibly nobody else.

Two cheap guards: keep the reference app honest as a second consumer, and note in the commit when something was built because the legal app needed it. Future readers will want to know which decisions were general and which were matter-management workarounds.
