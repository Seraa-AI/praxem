import type { OutboundMessage } from '@noda/protocol'
import type { Principal } from './context'
import type { Runtime } from './runtime'
import { RuntimeError } from './runtime'

/**
 * Turns "the user asked for something" into a thread (brief §6): a user message,
 * then an assistant message built incrementally from typed parts while the
 * requested action runs. The action itself knows nothing about any of this.
 */
export class ThreadRuntime {
  private readonly running = new Map<string, AbortController>()

  constructor(private readonly runtime: Runtime) {}

  async send(input: {
    threadId: string
    message: OutboundMessage
    principal: Principal
  }): Promise<{ threadId: string; assistantMessageId: string }> {
    const { threadId, message, principal } = input

    const existing = await this.runtime.threadStore.get(threadId)
    if (!existing) {
      await this.runtime.threadStore.create({ id: threadId, orgId: principal.orgId })
    }

    await this.writeUserMessage(threadId, message)

    const assistantMessageId = this.runtime.id('msg')
    await this.runtime.emitThreadEvent(threadId, {
      type: 'message.started',
      messageId: assistantMessageId,
      role: 'assistant',
    })

    const controller = new AbortController()
    this.running.set(threadId, controller)

    try {
      if (message.command) {
        await this.runCommand({
          threadId,
          assistantMessageId,
          command: message.command,
          principal,
          signal: controller.signal,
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
          : { code: 'internal' as const, message: error instanceof Error ? error.message : String(error) }
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.failed',
        messageId: assistantMessageId,
        error: failure,
      })
    } finally {
      this.running.delete(threadId)
    }

    return { threadId, assistantMessageId }
  }

  /** Cancellation is a thread-level concern; actions only ever see an AbortSignal. */
  stop(threadId: string): boolean {
    const controller = this.running.get(threadId)
    controller?.abort(new Error('Stopped by user'))
    return Boolean(controller)
  }

  private async writeUserMessage(threadId: string, message: OutboundMessage): Promise<void> {
    const messageId = this.runtime.id('msg')
    await this.runtime.emitThreadEvent(threadId, { type: 'message.started', messageId, role: 'user' })

    if (message.text) {
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.part',
        messageId,
        part: { id: this.runtime.id('part'), name: 'text', data: { text: message.text } },
      })
    }
    if (message.resource) {
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.part',
        messageId,
        part: { id: this.runtime.id('part'), name: 'resource', data: message.resource },
      })
    }
    if (message.command) {
      await this.runtime.emitThreadEvent(threadId, {
        type: 'message.part',
        messageId,
        part: { id: this.runtime.id('part'), name: 'command', data: message.command },
      })
    }

    await this.runtime.emitThreadEvent(threadId, { type: 'message.completed', messageId })
  }

  private async runCommand(input: {
    threadId: string
    assistantMessageId: string
    command: { action: string; input?: unknown }
    principal: Principal
    signal: AbortSignal
  }): Promise<void> {
    const { threadId, assistantMessageId, command, principal, signal } = input
    const callId = this.runtime.id('call')
    const partId = this.runtime.id('part')
    const writer = this.runtime.threadWriter(threadId, assistantMessageId)

    // The `action` part is updated in place, so clients render one row that
    // transitions running -> completed rather than three stacked rows.
    await writer.update(partId, 'action', { actionId: command.action, status: 'running', callId })

    try {
      const { output } = await this.runtime.invoke(command.action, command.input, {
        principal,
        signal,
        thread: { threadId, messageId: assistantMessageId },
        trace: { callId },
      })
      await writer.update(partId, 'action', {
        actionId: command.action,
        status: 'completed',
        callId,
        output,
      })
    } catch (error) {
      await writer.update(partId, 'action', {
        actionId: command.action,
        status: 'failed',
        callId,
        error: error instanceof Error ? error.message : String(error),
      })
      throw error
    }
  }
}

export function createThreadRuntime(runtime: Runtime): ThreadRuntime {
  return new ThreadRuntime(runtime)
}
