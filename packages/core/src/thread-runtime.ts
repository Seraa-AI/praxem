import type { OutboundMessage, OutboundPart } from '@noda/protocol'
import { spreadIf } from './optional'
import type { Principal } from './context'
import type { Thread, TurnLease } from './thread'
import type { Runtime } from './runtime'
import { RuntimeError, toWireError } from './runtime'
import { unrefIfPossible } from './timers'

/**
 * Turns "the user asked for something" into a thread (brief §6): a user message,
 * then an assistant message built incrementally from typed parts while the
 * requested action runs. The action itself knows nothing about any of this.
 */
/**
 * One thread's execution state.
 *
 * `tail` is the promise every queued turn chains onto, which is what makes
 * turns run one at a time. `generation` is what `stop` bumps, so a turn still
 * waiting its go can tell that the stop was meant for it too.
 */
interface ThreadTurns {
  /** Serialises authorization, first creation and receipt writes for this thread. */
  admission: Promise<void>
  tail: Promise<void>
  queued: number
  generation: number
  active?: { invocationId: string; controller: AbortController } | undefined
}

export interface ThreadRuntimeOptions {
  /**
   * How many turns may wait behind the one running, per thread.
   *
   * Serialising without a ceiling turns a fast sender into unbounded memory, so
   * past this the send is refused rather than accepted and never reached.
   */
  maxQueuedTurns?: number
  /** Reconcile durable cancellation state when a Pub/Sub notification is lost. */
  cancellationPollMs?: number
  /**
   * How long a turn's lease survives without a heartbeat.
   *
   * Long enough that a slow turn is not overtaken while it is still working,
   * short enough that a process dying mid-turn does not hold the thread shut
   * for the rest of the day. Defaults to fifteen seconds.
   */
  turnLeaseMs?: number
  /** How long to wait for a turn running in another process. Defaults to 30s. */
  turnWaitMs?: number
}

export class ThreadRuntime {
  private readonly turns = new Map<string, ThreadTurns>()

  constructor(
    private readonly runtime: Runtime,
    private readonly options: ThreadRuntimeOptions = {},
  ) {}

  /**
   * Take a turn in a thread, after any turn already taking one.
   *
   * Turns are serialised per thread because a thread is a conversation: two
   * running at once interleave their messages and produce a transcript nobody
   * said — `user, user, assistant, assistant` for two questions that were each
   * meant to be answered before the next was asked.
   *
   * Serialised rather than refused, because sending a second line before the
   * first is answered is normal use, not an error. Different threads are
   * unaffected: the queue is per thread, not global.
   */
  async send(input: {
    threadId: string
    message: OutboundMessage
    principal: Principal
    /** The kind of work, when this send is what creates the thread. */
    definition?: string
  }): Promise<{ threadId: string; assistantMessageId: string }> {
    const state = this.stateFor(input.threadId)

    if (state.queued >= (this.options.maxQueuedTurns ?? 8)) {
      throw new RuntimeError(
        'conflict',
        `Too many turns waiting on thread "${input.threadId}". Let the current one finish.`,
      )
    }

    // The slot is taken before anything is awaited. Admission control that
    // runs after an await is not admission control: every concurrent sender
    // passes the check while the others are still opening the thread, and a
    // refused sender would already have written a message nobody will answer.
    //
    // Captured here too: a stop that lands while this turn is still waiting was
    // meant for it as well, and it should not start afterwards.
    const generation = state.generation
    state.queued += 1

    let prepared!: { thread: Thread; userMessageId: string; cancellationVersion: number }
    const admission = state.admission.then(async () => {
      // Captured before the message is accepted. A cancellation requested after
      // this point applies to this turn, including while it waits in the queue.
      const cancellationVersion = await this.runtime.threadStore.cancellationVersion(input.threadId)
      const thread = await this.openThread(input)
      const userMessageId = await this.writeUserMessage(input.threadId, input.message)
      prepared = { thread, userMessageId, cancellationVersion }
    })
    // A refused or failed sender must not wedge admission for the next one.
    state.admission = admission.then(
      () => undefined,
      () => undefined,
    )

    try {
      // Written on receipt, not when this turn gets its go. What somebody said
      // is not work waiting to be done, and holding it back until the queue
      // reached it made a message sent behind a long turn indistinguishable
      // from one that was dropped — measured at twenty seconds of a thread
      // showing nothing at all.
      await admission
    } catch (error) {
      state.queued -= 1
      throw error
    }

    // Let messages already admitted in this turn of the event loop finish
    // recording before execution starts. They were all said before the first
    // answer began, so the durable transcript must show them in that order.
    await state.admission

    await this.publishStatus(input.threadId)

    const turn = state.tail.then(async () => {
      state.queued -= 1
      if (state.generation !== generation) {
        await this.publishStatus(input.threadId)
        throw new RuntimeError('conflict', 'Stopped before this turn started')
      }
      return this.runTurn({ ...input, ...prepared })
    })

    // The chain must survive a failed turn, or one error would wedge the thread
    // for the life of the process.
    state.tail = turn.then(
      () => undefined,
      () => undefined,
    )

    return turn
  }

  /**
   * What the thread is doing, told rather than left to be inferred.
   *
   * Transient: it describes now, so it must not enter the log — a cursor for it
   * would make a reconnecting client replay a status that has since changed.
   */
  private async publishStatus(threadId: string): Promise<void> {
    const state = this.turns.get(threadId)
    await this.runtime.publish(this.runtime.topics.thread(threadId), {
      t: 'thread.status',
      threadId,
      status: {
        running: state?.active !== undefined,
        ...(state?.active ? { activeMessageId: state.active.invocationId } : {}),
        queued: state?.queued ?? 0,
      },
    })
  }

  /**
   * Resolve the thread, authorize the sender, and create it if this send is
   * what brings it into existence.
   *
   * Ahead of the queue because a refused sender should be refused now, not
   * after waiting behind a turn they were never allowed to follow.
   */
  private async openThread(input: {
    threadId: string
    principal: Principal
    definition?: string
  }): Promise<Thread> {
    const { threadId, principal } = input

    const existing = await this.runtime.threadStore.get(threadId)
    const definitionId =
      existing?.definitionId ?? this.resolveDefinition(input.definition)?.definitionId
    const definition = definitionId ? this.runtime.app.threads[definitionId] : undefined

    const prospective: Thread = existing ?? {
      id: threadId,
      orgId: principal.orgId,
      ...(definitionId ? { definitionId } : {}),
      createdAt: new Date().toISOString(),
    }

    if (definition) {
      const allowed = existing
        ? await definition.access.participate({ thread: existing, principal })
        : await (definition.access.create ?? definition.access.participate)({
            thread: prospective,
            principal,
          })

      if (!allowed) {
        throw new RuntimeError(
          'forbidden',
          existing
            ? `Not allowed to send to thread "${threadId}"`
            : `Not allowed to start thread "${threadId}"`,
        )
      }
    }

    return (
      existing ??
      (await this.runtime.threadStore.create({
        id: threadId,
        orgId: principal.orgId,
        ...(definitionId ? { definitionId } : {}),
      }))
    )
  }

  /**
   * Which kind of work a new thread is, from what the sender named.
   *
   * An app declaring exactly one kind need not say which — there is nothing to
   * be ambiguous about, and making every client name it would be ceremony. An
   * app declaring several must, because guessing which one a message belongs to
   * would pick a security policy on the sender's behalf.
   */
  private resolveDefinition(named?: string): { definitionId: string } | undefined {
    const declared = Object.keys(this.runtime.app.threads)

    if (named) {
      if (!this.runtime.app.threads[named]) {
        throw new RuntimeError('bad_request', `No thread definition "${named}" in this app`)
      }
      return { definitionId: named }
    }

    if (declared.length === 1) return { definitionId: declared[0]! }
    if (declared.length === 0) return undefined

    throw new RuntimeError(
      'bad_request',
      `This app declares ${declared.length} thread definitions (${declared.join(', ')}), ` +
        'so a send must name which kind of thread it is starting.',
    )
  }

  private stateFor(threadId: string): ThreadTurns {
    const existing = this.turns.get(threadId)
    if (existing) return existing

    const created: ThreadTurns = {
      admission: Promise.resolve(),
      tail: Promise.resolve(),
      queued: 0,
      generation: 0,
    }
    this.turns.set(threadId, created)
    return created
  }

  private async runTurn(input: {
    threadId: string
    message: OutboundMessage
    principal: Principal
    definition?: string
    /** Resolved, authorized and created before this turn was queued. */
    thread: Thread
    /** The message this turn is answering, written when it was received. */
    userMessageId: string
    /** Durable cancellation generation when this turn was accepted. */
    cancellationVersion: number
  }): Promise<{ threadId: string; assistantMessageId: string }> {
    const { threadId, message, principal, thread } = input

    // The kind was fixed when the thread was created and is read back here: a
    // later send cannot redefine what a thread is, which is the difference
    // between a declaration and a suggestion.
    const definition = thread.definitionId
      ? this.runtime.app.threads[thread.definitionId]
      : undefined

    const assistantMessageId = this.runtime.id('msg')
    const controller = new AbortController()
    const state = this.stateFor(threadId)
    let cancellation: { close(): void } | undefined

    // The in-process queue orders turns in this process; the lease orders them
    // in the thread. Without it two workers each believe they are next and the
    // transcript interleaves two conversations nobody had.
    const lease = await this.takeTurnLease(threadId, controller)

    try {
      // Acquiring the lease precedes the first assistant mutation. A process
      // waiting elsewhere has accepted a user message, but it has not started
      // an assistant turn and cannot leave a phantom streaming message behind.
      await this.runtime.emitThreadEvent(
        threadId,
        { type: 'message.started', messageId: assistantMessageId, role: 'assistant' },
        { lease: lease.value },
      )
      // Identified by the message it is producing rather than by its thread, so
      // clearing it later cannot clear somebody else's.
      state.active = { invocationId: assistantMessageId, controller }
      cancellation = await this.watchCancellation(
        threadId,
        input.cancellationVersion,
        controller,
        state,
      )
      controller.signal.throwIfAborted()
      await this.publishStatus(threadId)

      // A command part is what turns a message into work. Everything else in the
      // message is durable context for it.
      const commands = message.parts.filter(isCommand)

      for (const command of commands) {
        await this.runCommand({
          threadId,
          assistantMessageId,
          command: { action: command.action, input: command.input },
          principal,
          signal: controller.signal,
          answering: input.userMessageId,
          lease: lease.value,
        })
      }

      // No command: the request is in words, and the thread's own declaration
      // says what answers it. An action, so a message answered by a model is
      // validated, wrapped in middleware, committed and projected exactly like
      // a button press. No declaration means the message is durable context and
      // nothing more — the honest outcome, not an error.
      const handler = definition?.messages?.action
      if (commands.length === 0 && handler) {
        await this.runCommand({
          threadId,
          assistantMessageId,
          command: {
            action: handler.id,
            input: {
              text: message.parts
                .filter(
                  (part): part is Extract<OutboundPart, { type: 'text' }> => part.type === 'text',
                )
                .map((part) => part.text)
                .join('\n'),
            },
          },
          principal,
          signal: controller.signal,
          answering: input.userMessageId,
          lease: lease.value,
        })
      }
      await this.runtime.emitThreadEvent(
        threadId,
        { type: 'message.completed', messageId: assistantMessageId },
        { lease: lease.value },
      )
    } catch (error) {
      // Broadcast to every subscriber of the thread, so it carries only what
      // a client may see. An unclassified error is logged here instead.
      if (!(error instanceof RuntimeError)) {
        this.runtime.log.error(
          'thread.turn-failed',
          'A thread turn failed with an unclassified error.',
          {
            error,
            threadId,
          },
        )
      }
      const failure = toWireError(error)
      await this.runtime.emitThreadEvent(
        threadId,
        { type: 'message.failed', messageId: assistantMessageId, error: failure },
        { lease: lease.value },
      )
    } finally {
      // Only if it is still this turn. Keyed by thread alone, a finishing turn
      // would clear whichever turn happened to be running by then — after which
      // `stop` has nothing to cancel and the work runs on regardless.
      if (state.active?.invocationId === assistantMessageId) state.active = undefined
      cancellation?.close()
      await lease.release().catch(() => {})
      await this.publishStatus(threadId)
    }

    return { threadId, assistantMessageId }
  }

  /**
   * Cancellation is a thread-level concern; actions only ever see an AbortSignal.
   *
   * Takes a principal for the same reason `send` does: stopping work someone
   * else started is an act on a thread, not a consequence of knowing its id.
   * Asynchronous because answering that properly means loading the durable
   * thread and asking a policy that may itself be async — a synchronous stop
   * could only ever have been an unchecked one.
   */
  async stop(input: { threadId: string; principal: Principal }): Promise<boolean> {
    const thread = await this.runtime.threadStore.get(input.threadId)
    if (!thread) return false
    const definition = thread?.definitionId
      ? this.runtime.app.threads[thread.definitionId]
      : undefined

    // Authorized before the state is even consulted, so a refused caller
    // cannot learn whether there was anything running to stop.
    if (
      thread &&
      definition &&
      !(await definition.access.stop({ thread, principal: input.principal }))
    ) {
      throw new RuntimeError('forbidden', `Not allowed to stop thread "${input.threadId}"`)
    }

    // State first, notification second. Pub/Sub makes cancellation prompt;
    // the durable generation makes it correct across startup races and
    // subscriber disconnects.
    const version = await this.runtime.threadStore.requestCancellation(input.threadId)
    try {
      await this.runtime.publish(this.runtime.topics.control(input.threadId), {
        t: 'thread.cancel',
        threadId: input.threadId,
        version,
      })
    } catch {
      // The durable request already succeeded. A disconnected worker will see
      // it at its next reconciliation, so notification failure must not turn an
      // accepted cancellation into a reported failure.
    }

    const state = this.turns.get(input.threadId)
    if (!state) return true

    // Applied locally as well, because the subscription exists only while a
    // turn is running here — and a stop must also cancel turns that are queued
    // and have subscribed to nothing yet.
    state.generation += 1
    state.active?.controller.abort(new Error('Stopped by user'))
    state.active = undefined
    await this.publishStatus(input.threadId)
    return true
  }

  /**
   * Observe cancellation through a fast notification and durable reconciliation.
   *
   * Subscribing before the first read closes the startup gap: a cancellation
   * either arrives live or is visible in the version read afterwards. Polling
   * closes the corresponding reconnect gap because Redis Pub/Sub deliberately
   * does not replay messages missed while disconnected.
   */
  private async watchCancellation(
    threadId: string,
    acceptedVersion: number,
    controller: AbortController,
    state: ThreadTurns,
  ): Promise<{ close(): void }> {
    let observedVersion = acceptedVersion
    let closed = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cancel = (version: number, reason?: string) => {
      if (version <= observedVersion) return
      observedVersion = version
      state.generation += 1
      controller.abort(new Error(reason ?? 'Stopped by user'))
      if (state.active?.controller === controller) state.active = undefined
      // Cancellation is already durable and the action has been signalled.
      // A transient UI-status failure must not become an unhandled rejection.
      void this.publishStatus(threadId).catch(() => {})
    }

    const control = await this.runtime.subscribe(
      this.runtime.topics.control(threadId),
      (message) => {
        if (message.t !== 'thread.cancel' || message.threadId !== threadId) return
        cancel(message.version, message.reason)
      },
    )

    try {
      cancel(await this.runtime.threadStore.cancellationVersion(threadId))
    } catch (error) {
      control.close()
      throw error
    }

    const poll = () => {
      if (closed || controller.signal.aborted) return
      timer = setTimeout(
        async () => {
          try {
            const version = await this.runtime.threadStore.cancellationVersion(threadId)
            if (!closed) cancel(version)
          } catch {
            // A transient read failure is precisely when the next reconciliation
            // matters. Keep the watcher alive; execution owns its own failures.
          } finally {
            poll()
          }
        },
        Math.max(1, this.options.cancellationPollMs ?? 1000),
      )
      unrefIfPossible(timer)
    }
    poll()

    return {
      close() {
        closed = true
        if (timer) clearTimeout(timer)
        control.close()
      },
    }
  }

  /**
   * Hold the right to run a turn in this thread until it finishes.
   *
   * Waits rather than refuses, because a second message on a busy thread is
   * normal use and the in-process queue already treats it that way — the lease
   * only extends that to threads whose turn is running somewhere else.
   *
   * The heartbeat is what makes the lease safe to expire. A holder that stops
   * renewing is presumed dead and its lease is taken over; a holder that finds
   * its own renewal refused has *been* taken over, and must abort — otherwise
   * two processes run one thread, each believing it is the one, which is the
   * failure the lease exists to prevent.
   */
  private async takeTurnLease(
    threadId: string,
    controller: AbortController,
  ): Promise<{ value: TurnLease; release(): Promise<void> }> {
    const signal = controller.signal
    const leaseMs = this.options.turnLeaseMs ?? 15_000
    const waitMs = this.options.turnWaitMs ?? 30_000
    const holder = this.runtime.id('turn')
    const store = this.runtime.threadStore

    const deadline = Date.now() + waitMs
    let lease: TurnLease | undefined
    while (!(lease = await store.acquireTurn(threadId, { holder, leaseMs }))) {
      if (Date.now() >= deadline) {
        throw new RuntimeError(
          'conflict',
          `Thread "${threadId}" is running a turn elsewhere and did not finish in time.`,
        )
      }
      if (signal.aborted) throw signal.reason ?? new Error('Stopped before this turn started')
      // Polled rather than notified: a lease released by a process that then
      // crashed would leave a waiter listening for an event nobody will send.
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, leaseMs / 4)))
    }

    // Renewed at a third of the lease, so two heartbeats can be lost to a slow
    // network before anything is presumed dead.
    const timer = setInterval(
      () => {
        void store
          .renewTurn(threadId, lease, leaseMs)
          .then((held) => {
            if (held) return
            // Somebody else is running this thread now. Stopping is the only
            // honest response: continuing would write into a transcript another
            // process believes it owns, and both would be half right.
            clearInterval(timer)
            controller.abort(
              new Error(`Lost the turn lease on thread "${threadId}" — another process took it`),
            )
          })
          .catch(() => {
            // A transient failure is not a lost lease. The next beat decides, and
            // the lease outlives three of them.
          })
      },
      Math.max(1, Math.floor(leaseMs / 3)),
    )
    unrefIfPossible(timer)

    return {
      value: lease,
      async release() {
        clearInterval(timer)
        await store.releaseTurn(threadId, lease)
      },
    }
  }

  private async writeUserMessage(threadId: string, message: OutboundMessage): Promise<string> {
    const messageId = this.runtime.id('msg')
    await this.runtime.emitThreadEvent(threadId, {
      type: 'message.started',
      messageId,
      role: 'user',
      // Echoed so the sender can retire the copy it showed optimistically,
      // rather than rendering the same message twice.
      ...spreadIf('clientId', message.clientId),
    })

    for (const part of message.parts) {
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.part',
        messageId,
        part: { id: this.runtime.id('part'), name: part.type, data: dataOf(part) },
      })
    }

    await this.runtime.emitThreadEvent(threadId, { type: 'message.completed', messageId })
    return messageId
  }

  private async runCommand(input: {
    threadId: string
    assistantMessageId: string
    command: { action: string; input?: unknown }
    principal: Principal
    signal: AbortSignal
    /** The message this turn answers, so history can stop there. */
    answering?: string
    lease: TurnLease
  }): Promise<void> {
    const { threadId, assistantMessageId, command, principal, signal, lease } = input
    const callId = this.runtime.id('call')
    const partId = this.runtime.id('part')
    const writer = this.runtime.threadWriter(threadId, assistantMessageId, lease)

    // The `action` part is updated in place, so clients render one row that
    // transitions running -> completed rather than three stacked rows.
    await writer.write({
      id: partId,
      type: 'action',
      data: { actionId: command.action, status: 'running', callId },
    })

    try {
      const { output } = await this.runtime.invoke(command.action, command.input, {
        principal,
        signal,
        thread: {
          threadId,
          messageId: assistantMessageId,
          lease,
          ...spreadIf('answering', input.answering),
        },
        trace: { callId },
      })
      await writer.write({
        id: partId,
        type: 'action',
        data: { actionId: command.action, status: 'completed', callId, output },
      })
    } catch (error) {
      await writer.write({
        id: partId,
        type: 'action',
        data: {
          actionId: command.action,
          status: 'failed',
          callId,
          error: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }
}

function isCommand(part: OutboundPart): part is Extract<OutboundPart, { type: 'command' }> {
  return part.type === 'command'
}

/** The wire part minus its discriminant — what gets stored as the part payload. */
function dataOf(part: OutboundPart): unknown {
  switch (part.type) {
    case 'text':
      return { text: part.text }
    case 'resource':
      return part.resource
    case 'command':
      return { action: part.action, input: part.input }
  }
}

export function createThreadRuntime(
  runtime: Runtime,
  options: ThreadRuntimeOptions = {},
): ThreadRuntime {
  return new ThreadRuntime(runtime, options)
}
