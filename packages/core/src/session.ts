import type { ClientFrame, ResumeMode, ServerFrame, Topic } from '@noda/protocol'
import { selectResume } from './resume'
import type { Subscription } from './backplane'
import type { Principal } from './context'
import type { Runtime } from './runtime'
import type { ThreadRuntime } from './thread-runtime'

/**
 * One socket per client, many logical topics multiplexed over it (brief §12).
 * This class holds all of that logic transport-free: `@noda/node-ws` supplies a
 * `send` function and feeds it raw frames, and any other host can do the same.
 */
export interface SessionOptions {
  runtime: Runtime
  threads: ThreadRuntime
  principal: Principal
  send: (frame: ServerFrame) => void
}

export class Session {
  private readonly subscriptions = new Map<Topic, Subscription>()

  constructor(private readonly options: SessionOptions) {}

  async handle(frame: ClientFrame): Promise<void> {
    switch (frame.t) {
      case 'topic.join':
        return this.join(frame.topic, frame.cursor)
      case 'topic.leave':
        return this.leave(frame.topic)
      case 'thread.send':
        await this.options.threads.send({
          threadId: frame.threadId,
          message: frame.message,
          principal: this.options.principal,
        })
        return
      case 'thread.stop':
        this.options.threads.stop(frame.threadId)
        return
      default:
        this.options.send({ t: 'error', code: 'bad_request', message: 'Unknown frame' })
    }
  }

  private async leave(topic: Topic): Promise<void> {
    this.subscriptions.get(topic)?.close()
    this.subscriptions.delete(topic)
  }

  private async join(topic: Topic, cursor?: string): Promise<void> {
    if (this.subscriptions.has(topic)) {
      this.options.send({ t: 'topic.ready', topic })
      return
    }

    const subscription = await this.options.runtime.subscribe(topic, (frame) => {
      this.options.send(frame)
    })
    this.subscriptions.set(topic, subscription)

    // Replay before acking, so a reconnecting client sees every event it missed
    // exactly once and in order (brief §14).
    const replay = await this.replay(topic, cursor)
    this.options.send({
      t: 'topic.ready',
      topic,
      ...(replay.cursor ? { cursor: replay.cursor } : {}),
      ...(replay.mode ? { resume: replay.mode } : {}),
    })
  }

  /**
   * Decide what kind of replay this client gets, send it, and report the mode
   * so the ack can carry it.
   *
   * An expired cursor replays everything rather than guessing a starting point:
   * a silently wrong offset is worse than a re-send, because the client believes
   * it has a complete thread when it has a fragment.
   */
  private async replay(
    topic: Topic,
    cursor?: string,
  ): Promise<{ cursor?: string | undefined; mode?: ResumeMode | undefined }> {
    const threadId = this.options.runtime.topics.threadIdOf(topic)
    if (!threadId) return {}

    const store = this.options.runtime.threadStore
    const all = await store.readFrom(threadId)
    const resolution = selectResume({
      cursor,
      cursorFound: cursor === undefined || all.some((entry) => entry.cursor === cursor),
      hasEvents: all.length > 0,
    })

    const entries =
      resolution.mode === 'offset' ? await store.readFrom(threadId, resolution.after) : all

    if (resolution.mode !== 'none') {
      for (const entry of entries) {
        this.options.send({ t: 'thread.event', threadId, cursor: entry.cursor, event: entry.event })
      }
    }

    return { cursor: entries.at(-1)?.cursor ?? cursor, mode: resolution.mode }
  }

  close(): void {
    for (const subscription of this.subscriptions.values()) subscription.close()
    this.subscriptions.clear()
  }
}

export function createSession(options: SessionOptions): Session {
  return new Session(options)
}
