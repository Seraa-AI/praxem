import type { OutboundMessage, OutboundPart } from '@noda/protocol'
import type { Principal } from './context'
import type { Thread } from './thread'
import type { Runtime } from './runtime'
import { RuntimeError } from './runtime'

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

    let prepared!: { thread: Thread; userMessageId: string }
    const admission = state.admission.then(async () => {
      const thread = await this.openThread(input)
      const userMessageId = await this.writeUserMessage(input.threadId, input.message)
      prepared = { thread, userMessageId }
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
  }): Promise<{ threadId: string; assistantMessageId: string }> {
    const { threadId, message, principal, thread } = input

    // The kind was fixed when the thread was created and is read back here: a
    // later send cannot redefine what a thread is, which is the difference
    // between a declaration and a suggestion.
    const definition = thread.definitionId
      ? this.runtime.app.threads[thread.definitionId]
      : undefined

    const assistantMessageId = this.runtime.id('msg')
    await this.runtime.emitThreadEvent(threadId, {
      type: 'message.started',
      messageId: assistantMessageId,
      role: 'assistant',
    })

    const controller = new AbortController()
    const state = this.stateFor(threadId)
    // Identified by the message it is producing rather than by its thread, so
    // clearing it later cannot clear somebody else's.
    state.active = { invocationId: assistantMessageId, controller }

    // Listening only while a turn is running here. A process that holds no turn
    // for this thread has nothing to cancel, and subscribing anyway would put
    // every instance on every thread's control topic.
    const control = await this.runtime.subscribe(
      this.runtime.topics.control(threadId),
      (message) => {
        if (message.t !== 'thread.cancel') return
        // Whoever published it already decided the caller may stop this thread.
        // A control topic is reachable only by processes, and re-checking here
        // would need a principal that was never serialized onto the message.
        state.generation += 1
        state.active?.controller.abort(new Error(message.reason ?? 'Stopped by user'))
        state.active = undefined
        void this.publishStatus(threadId)
      },
    )

    await this.publishStatus(threadId)

    try {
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
        })
      }
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.completed',
        messageId: assistantMessageId,
      })
    } catch (error) {
      const failure =
        error instanceof RuntimeError
          ? { code: error.code, message: error.message }
          : {
              code: 'internal' as const,
              message: error instanceof Error ? error.message : String(error),
            }
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.failed',
        messageId: assistantMessageId,
        error: failure,
      })
    } finally {
      // Only if it is still this turn. Keyed by thread alone, a finishing turn
      // would clear whichever turn happened to be running by then — after which
      // `stop` has nothing to cancel and the work runs on regardless.
      if (state.active?.invocationId === assistantMessageId) state.active = undefined
      control.close()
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

    const state = this.turns.get(input.threadId)

    // Read before publishing. A backplane that delivers synchronously hands the
    // message straight back to this process, which clears the active turn — and
    // then the answer to "was anything running" would be no, because we had
    // just stopped it ourselves.
    const wasRunning = Boolean(state?.active)

    // Published, not only applied here. The turn may be running in another
    // process — a worker that took the job — and a stop that reached into this
    // process's own map would silently do nothing, which is the failure that
    // arrives the day the worker moves out of the web process.
    await this.runtime.publish(this.runtime.topics.control(input.threadId), {
      t: 'thread.cancel',
      threadId: input.threadId,
    })

    if (!state) return false

    // Applied locally as well, because the subscription exists only while a
    // turn is running here — and a stop must also cancel turns that are queued
    // and have subscribed to nothing yet.
    state.generation += 1
    state.active?.controller.abort(new Error('Stopped by user'))
    state.active = undefined
    await this.publishStatus(input.threadId)
    return wasRunning
  }

  private async writeUserMessage(threadId: string, message: OutboundMessage): Promise<string> {
    const messageId = this.runtime.id('msg')
    await this.runtime.emitThreadEvent(threadId, {
      type: 'message.started',
      messageId,
      role: 'user',
      // Echoed so the sender can retire the copy it showed optimistically,
      // rather than rendering the same message twice.
      ...(message.clientId ? { clientId: message.clientId } : {}),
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
  }): Promise<void> {
    const { threadId, assistantMessageId, command, principal, signal } = input
    const callId = this.runtime.id('call')
    const partId = this.runtime.id('part')
    const writer = this.runtime.threadWriter(threadId, assistantMessageId)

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
          ...(input.answering ? { answering: input.answering } : {}),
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
