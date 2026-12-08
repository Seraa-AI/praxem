import { cursorAtOrBefore } from '@praxem/protocol'
import { spreadIf } from './optional'
import type { ClientFrame, ResumeMode, ServerFrame, Topic } from '@praxem/protocol'
import { selectResume } from './resume'
import type { Subscription } from './backplane'
import { isClientBound } from './backplane'
import type { Principal } from './context'
import type { Runtime } from './runtime'
import type { ThreadRuntime } from './thread-runtime'

/**
 * One socket per client, many logical topics multiplexed over it (brief §12).
 * Not a signed-in user: login sessions are the app's, and reach Praxem only as
 * the principal its resolver returns (see the "Signing in" docs).
 * This class holds all of that logic transport-free: `@praxem/node-ws` supplies a
 * `send` function and feeds it raw frames, and any other host can do the same.
 */
export interface SessionOptions {
  runtime: Runtime
  threads: ThreadRuntime
  principal: Principal
  send: (frame: ServerFrame) => void
  /**
   * Live frames one join may hold while its replay runs. Defaults to
   * `DEFAULT_MAX_HELD_FRAMES`. A topic busy enough to exceed it during one
   * replay is refused rather than buffered without bound.
   */
  maxHeldFrames?: number
  /**
   * This session stopped buffering for a peer that is not keeping up. A
   * transport should drop the connection: the client reconnects and resumes
   * from its cursors, which is the recovery a dropped buffer needs.
   */
  overloaded?: (reason: string) => void
  /**
   * Frames from this socket handled at once. Past it, a frame is refused with
   * `overloaded` rather than queued, so one socket flooding `thread.send`
   * cannot take the process with it. Defaults to `DEFAULT_MAX_FRAMES_IN_FLIGHT`.
   */
  maxFramesInFlight?: number
}

/** See `SessionOptions.maxFramesInFlight`. */
export const DEFAULT_MAX_FRAMES_IN_FLIGHT = 256

/** How many events a replay reads at once. */
const REPLAY_PAGE = 1_000

/** See `SessionOptions.maxHeldFrames`. */
export const DEFAULT_MAX_HELD_FRAMES = 10_000

export class Session {
  private readonly subscriptions = new Map<Topic, Subscription>()
  /** Joins still in flight, so two frames for one topic cannot both subscribe. */
  private readonly joining = new Map<Topic, Promise<void>>()
  private closed = false
  private framesInFlight = 0

  /** Who this socket speaks for. Replaced by `revalidate` when the host says it changed. */
  private principal: Principal

  constructor(private readonly options: SessionOptions) {
    this.principal = options.principal
  }

  /** Who every frame on this socket currently executes as. */
  get currentPrincipal(): Principal {
    return this.principal
  }

  /**
   * Ask again whether this socket may observe what it is subscribed to — as
   * `principal`, when the host says the identity changed, or as it is.
   *
   * A join is authorized once, so without this a socket that joined while a
   * record was readable keeps receiving it after a role change, a removed
   * membership or a revoked share. Each topic now refused is unsubscribed and
   * the client is told, naming the topic, so it can drop what it holds for
   * it. A policy that cannot answer denies, as on a provisional join.
   *
   * Joins still in flight finish first, so none completes under the identity
   * this is replacing. Returns the topics revoked.
   */
  async revalidate(principal?: Principal): Promise<Topic[]> {
    if (principal) this.principal = principal
    await Promise.all([...this.joining.values()].map((join) => join.catch(() => undefined)))
    const revoked: Topic[] = []
    for (const [topic, subscription] of [...this.subscriptions]) {
      const allowed = await this.options.runtime
        .canObserve(this.principal, topic)
        .catch(() => false)
      if (allowed || this.closed || this.subscriptions.get(topic) !== subscription) continue
      subscription.close()
      this.subscriptions.delete(topic)
      revoked.push(topic)
      this.options.send({
        t: 'error',
        code: 'forbidden',
        message: `No longer allowed to observe "${topic}"`,
        topic,
      })
    }
    return revoked
  }

  async handle(frame: ClientFrame): Promise<void> {
    // A frame can arrive after the socket went away — the transport has already
    // read it by then. Acting on it would subscribe on behalf of a connection
    // that can no longer receive anything.
    if (this.closed) return

    if (this.framesInFlight >= (this.options.maxFramesInFlight ?? DEFAULT_MAX_FRAMES_IN_FLIGHT)) {
      this.options.send({
        t: 'error',
        code: 'overloaded',
        message: `Too many frames in flight on this connection; "${frame.t}" was not handled.`,
        ...('topic' in frame ? { topic: frame.topic } : {}),
      })
      return
    }
    this.framesInFlight++
    try {
      await this.dispatch(frame)
    } finally {
      this.framesInFlight--
    }
  }

  private async dispatch(frame: ClientFrame): Promise<void> {
    switch (frame.t) {
      case 'topic.join':
        return this.join(frame.topic, frame.cursor)
      case 'topic.leave':
        return this.leave(frame.topic)
      case 'thread.send':
        await this.options.threads.send({
          threadId: frame.threadId,
          message: frame.message,
          principal: this.principal,
          ...spreadIf('definition', frame.definition),
        })
        return
      case 'thread.stop':
        // Symmetrical with `send`: stopping work is an act on a thread, not a
        // consequence of knowing its id, so it carries who is asking. The
        // authorization itself belongs in the thread runtime, next to the rest
        // of the thread's rules — and it is awaited, because a refusal that
        // nobody waits for is a refusal nobody hears.
        await this.options.threads.stop({
          threadId: frame.threadId,
          principal: this.principal,
        })
        return
      default:
        this.options.send({ t: 'error', code: 'bad_request', message: 'Unknown frame' })
    }
  }

  private async leave(topic: Topic): Promise<void> {
    this.subscriptions.get(topic)?.close()
    this.subscriptions.delete(topic)
  }

  /**
   * Join is idempotent: a second join for a topic already subscribed acks and
   * changes nothing, including its cursor.
   *
   * Stated rather than implied, because the alternative is defensible — a
   * client whose cache reset while the socket stayed up would want to
   * resynchronize — and a protocol that leaves it ambiguous gets one behaviour
   * on one transport and another elsewhere. To resynchronize, leave and rejoin.
   */
  private async join(topic: Topic, cursor?: string): Promise<void> {
    if (this.subscriptions.has(topic)) {
      this.options.send({ t: 'topic.ready', topic })
      return
    }

    // Two joins for one topic arriving back to back would both find no
    // subscription and both create one, because the check and the subscribe are
    // separated by an await.
    const inFlight = this.joining.get(topic)
    if (inFlight) return inFlight

    const attempt = this.performJoin(topic, cursor).finally(() => this.joining.delete(topic))
    this.joining.set(topic, attempt)
    return attempt
  }

  /**
   * Subscribe, replay, then start forwarding — with an explicit boundary
   * between the history and the live stream.
   *
   * Subscribing first and forwarding immediately looks right and is not:
   * an event published while the replay is still reading is delivered *before*
   * the history it comes after. That is not merely untidy. The client refuses
   * any event at or below the cursor it has applied — which is what makes
   * at-least-once delivery safe — so one early live frame advances the cursor
   * past the replay, and the replay then vanishes on arrival. The window is
   * exactly as long as reading history takes, which on a large thread is not
   * short.
   *
   * Replaying first and subscribing after has the opposite failure: anything
   * published in between is never delivered at all.
   *
   * So neither order works alone. Live frames are held until the replay is
   * done, then flushed with anything the replay already covered dropped.
   */
  private async performJoin(topic: Topic, cursor?: string): Promise<void> {
    const threadId = this.options.runtime.topics.threadIdOf(topic)
    const awaitingThread =
      threadId !== undefined && (await this.options.runtime.threadStore.get(threadId)) === null

    // The control plane is not observable, whatever a policy might say. It
    // carries instructions between processes, and a client that could join it
    // would learn when work is cancelled and by whom.
    if (this.options.runtime.topics.isControl(topic)) {
      this.options.send({
        t: 'error',
        code: 'forbidden',
        message: `Not allowed to observe "${topic}"`,
      })
      return
    }

    // Asked before anything is subscribed or replayed. Subscribing first and
    // checking after would already have opened the tap: a frame published in
    // that window reaches a caller the policy refuses.
    if (!(await this.options.runtime.canObserve(this.principal, topic))) {
      this.options.send({
        t: 'error',
        code: 'forbidden',
        // Deliberately says nothing about whether the topic exists.
        message: `Not allowed to observe "${topic}"`,
      })
      return
    }

    // Non-empty while the boundary is open; `undefined` once frames go straight
    // out. The handler closes over this rather than a flag so the two states
    // cannot disagree.
    let held: ServerFrame[] | undefined = []
    let authorizing: Promise<void> | undefined
    // Set when `held` passed its ceiling. The join then ends with a refusal
    // instead of a `topic.ready`, since frames it promised to deliver are gone.
    let overflowed = false

    // Resolved once the replay and `topic.ready` have gone out, with the cursor
    // the replay reached. A provisional release has to wait for both: it would
    // otherwise deliver live frames ahead of the history they follow, and
    // re-send whatever the replay already carried — the two failures this whole
    // boundary exists to prevent, reintroduced by the path that bypasses it.
    let joined: () => void
    const readyToRelease = new Promise<void>((resolve) => {
      joined = resolve
    })
    let replayedTo: string | undefined

    const subscription = await this.options.runtime.subscribe(topic, (message) => {
      // Control messages are addressed to processes, not to people. A session
      // must never forward one, which is why the backplane's type is wider than
      // what a client can be sent — the compiler asks the question here.
      if (!isClientBound(message)) return
      const frame = message

      if (!held) {
        this.options.send(frame)
        return
      }

      if (overflowed) return
      held.push(frame)
      if (held.length > (this.options.maxHeldFrames ?? DEFAULT_MAX_HELD_FRAMES)) {
        overflowed = true
        held.length = 0
        subscription.close()
        if (this.subscriptions.get(topic) === subscription) this.subscriptions.delete(topic)
        const reason = `"${topic}" published faster than its replay could finish`
        this.options.send({ t: 'error', code: 'overloaded', message: reason, topic })
        this.options.overloaded?.(reason)
        return
      }

      // An unknown thread is joinable so the normal subscribe-before-send flow
      // still works, but that must not become a tap an attacker can open before
      // somebody else creates the id. The first event means the thread now
      // exists; keep every frame held until its real definition authorizes the
      // principal, then release them in order or close the subscription.
      if (awaitingThread && !authorizing) {
        authorizing = this.authorizeCreatedThread({
          topic,
          subscription,
          readyToRelease,
          replayedTo: () => replayedTo,
          pending: () => held,
          release: (next) => {
            held = next
          },
        })
      }
    })

    try {
      // The socket can close while the subscribe is in flight, and a
      // subscription owned by a closed session would deliver forever.
      if (this.closed) {
        subscription.close()
        return
      }
      this.subscriptions.set(topic, subscription)

      const replay = await this.replay(topic, cursor)
      replayedTo = replay.cursor
      if (this.closed || overflowed) return

      if (!awaitingThread) {
        const pending = held
        held = undefined

        for (const frame of pending) {
          // Anything the replay already carried is a duplicate, not an update.
          // The client would ignore it, but sending it means the ack no longer
          // marks the boundary it claims to.
          if (coveredBy(frame, replay.cursor)) continue
          this.options.send(frame)
        }
      }

      this.options.send({
        t: 'topic.ready',
        topic,
        ...spreadIf('cursor', replay.cursor),
        ...spreadIf('resume', replay.mode),
      })
    } finally {
      // Every exit resolves it, including the ones that returned early. A gate
      // left closed holds a provisional subscriber's frames for the life of the
      // session and never delivers them.
      joined!()
    }
  }

  private async authorizeCreatedThread(input: {
    topic: Topic
    subscription: Subscription
    /** Resolves when the replay and `topic.ready` have been sent. */
    readyToRelease: Promise<void>
    /** How far that replay reached, known only once it has finished. */
    replayedTo: () => string | undefined
    pending: () => ServerFrame[] | undefined
    release: (held: ServerFrame[] | undefined) => void
  }): Promise<void> {
    const { topic, subscription, pending, release } = input

    // A policy that cannot answer denies. This runs from a subscription
    // callback rather than the request/frame promise, so letting an exception
    // escape would also become an unhandled rejection while the tap stayed
    // open and buffered forever.
    const allowed = await this.options.runtime.canObserve(this.principal, topic).catch(() => false)

    // Nothing goes out ahead of the join it belongs to — neither the frames nor
    // the refusal. A client that received either before `topic.ready` would be
    // told the boundary was somewhere it was not.
    await input.readyToRelease

    // The client may have left or disconnected while the policy was running.
    if (this.closed || this.subscriptions.get(topic) !== subscription) return

    if (!allowed) {
      subscription.close()
      this.subscriptions.delete(topic)
      release(undefined)
      this.options.send({
        t: 'error',
        code: 'forbidden',
        message: `Not allowed to observe "${topic}"`,
      })
      return
    }

    const frames = pending() ?? []
    release(undefined)

    const replayedTo = input.replayedTo()
    for (const frame of frames) {
      // The thread can be created between this join reading the store and its
      // replay running, in which case the replay already carried these.
      if (coveredBy(frame, replayedTo)) continue
      this.options.send(frame)
    }
  }

  /**
   * Decide what kind of replay this client gets, send it, and report the mode
   * so the ack can carry it.
   *
   * An expired cursor replays everything rather than guessing a starting point:
   * a silently wrong offset is worse than a re-send, because the client believes
   * it has a complete thread when it has a fragment.
   */
  /**
   * A record's current value, sent before `topic.ready`.
   *
   * A client reads a record over HTTP and joins its topic over the socket. A
   * write that lands after the read and before the subscription reaches
   * neither, and the client would show the old value until something else
   * changed it. Sending the value from inside the join closes that window:
   * the subscription is already live, live frames are held until this has
   * gone out, and the client's version guard drops whichever of the two is
   * older. Read as the joiner, so it is exactly what they may see.
   */
  private async snapshot(ref: { type: string; id: string }): Promise<void> {
    const { resources } = await this.options.runtime.resolve(ref.type, [ref.id], {
      principal: this.principal,
    })
    for (const envelope of resources) {
      if (envelope.id !== ref.id) continue
      this.options.send({
        t: 'resource.updated',
        resource: { type: envelope.type, id: envelope.id },
        data: envelope.data,
        ...spreadIf('version', envelope.version),
      })
    }
  }

  private async replay(
    topic: Topic,
    cursor?: string,
  ): Promise<{ cursor?: string | undefined; mode?: ResumeMode | undefined }> {
    const resource = this.options.runtime.topics.resourceOf(topic)
    if (resource) {
      await this.snapshot(resource)
      return {}
    }

    const threadId = this.options.runtime.topics.threadIdOf(topic)
    if (!threadId) return {}

    const store = this.options.runtime.threadStore

    // Ask the store, rather than reading the whole thread to work it out and
    // then reading it again for the part actually being sent.
    const resolution = selectResume({ cursor, ...(await store.describeResume(threadId, cursor)) })

    if (resolution.mode === 'none') return { cursor, mode: resolution.mode }

    // A page at a time. Reading a long thread whole held all of it in memory
    // for every join — a hundred thousand events was about 100 MB per joiner on
    // Redis, so a reconnect storm on one busy thread could take the process.
    let after = resolution.mode === 'offset' ? resolution.after : undefined
    let last = cursor
    for (;;) {
      const page = await store.readFrom(threadId, after, REPLAY_PAGE)
      for (const entry of page) {
        this.options.send({ t: 'thread.event', threadId, cursor: entry.cursor, event: entry.event })
      }
      last = page.at(-1)?.cursor ?? last
      if (page.length < REPLAY_PAGE || this.closed) break
      after = last
      // Between pages, everything else runs: a long replay is not a reason to
      // hold the loop for every other socket.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    return { cursor: last, mode: resolution.mode }
  }

  close(): void {
    this.closed = true
    for (const subscription of this.subscriptions.values()) subscription.close()
    this.subscriptions.clear()
  }
}

export function createSession(options: SessionOptions): Session {
  return new Session(options)
}

/** Whether the replay already delivered this frame. */
/** Anything the client understands. Control messages are deliberately not. */

function coveredBy(frame: ServerFrame, replayedThrough: string | undefined): boolean {
  if (!replayedThrough) return false
  // Only thread events carry a position, which is also the only kind a replay
  // produces. Everything else — a resource projection, a collection
  // invalidation — has no history to have been part of.
  return (
    frame.t === 'thread.event' &&
    frame.cursor !== undefined &&
    cursorAtOrBefore(frame.cursor, replayedThrough)
  )
}
