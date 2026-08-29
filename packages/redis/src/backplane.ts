import type { ServerFrame, Topic } from '@noda/protocol'
import type { Backplane, Subscription } from '@noda/core'
import type { RedisClient } from './client'

/**
 * Live projection across processes.
 *
 * This is the piece the whole multi-process story rests on: a worker committing
 * a mutation publishes here, and a browser socketed to the web process receives
 * it. Without it the worker's work is invisible until something unrelated
 * happens to refetch.
 *
 * Two connections, not one. A Redis client in subscriber mode may only issue
 * subscribe commands, so publishing down the same connection is an error rather
 * than a slowdown — which is a rule you learn once, at the point where a
 * publish inside a subscription handler fails for no visible reason.
 *
 * Delivery is at-most-once and that is deliberate: Redis pub/sub drops a
 * message for a subscriber that is not connected, and the outbox is what makes
 * projection durable. Making this reliable too would be two answers to one
 * question, and the outbox already has the harder half.
 */

export interface RedisBackplaneOptions {
  key: (...parts: string[]) => string
  /** Reports a frame that arrived but could not be decoded or delivered. */
  onError?: (error: unknown, channel: string) => void
}

export function createRedisBackplane(
  publisher: RedisClient,
  subscriber: RedisClient,
  options: RedisBackplaneOptions,
): Backplane {
  const { key } = options
  const onError = options.onError ?? ((error) => console.error('[noda:redis:backplane]', error))

  const channelFor = (topic: Topic) => key('topic', topic)

  /**
   * Handlers per channel, so N subscriptions to one topic cost one Redis
   * subscription. A socket-per-tab application would otherwise open a
   * subscription per tab per topic, and Redis counts those.
   */
  const handlers = new Map<string, Set<(frame: ServerFrame) => void>>()
  let listening = false

  const listen = () => {
    if (listening) return
    listening = true

    subscriber.on('message', (channel: string, payload: string) => {
      const listeners = handlers.get(channel)
      if (!listeners || listeners.size === 0) return

      let frame: ServerFrame
      try {
        frame = JSON.parse(payload) as ServerFrame
      } catch (error) {
        // A malformed payload is somebody else writing to our channel, or a
        // version mismatch. Dropping one frame beats throwing inside an event
        // handler, which would take the connection down with it.
        onError(error, channel)
        return
      }

      for (const listener of listeners) {
        try {
          listener(frame)
        } catch (error) {
          // One subscriber's handler must not stop the others receiving it.
          onError(error, channel)
        }
      }
    })
  }

  return {
    async publish(topic, frame) {
      await publisher.publish(channelFor(topic), JSON.stringify(frame))
    },

    async subscribe(topic, handler): Promise<Subscription> {
      listen()
      const channel = channelFor(topic)

      const existing = handlers.get(channel)
      const listeners = existing ?? new Set<(frame: ServerFrame) => void>()
      listeners.add(handler)
      handlers.set(channel, listeners)

      // Awaited before returning, so a caller that publishes immediately after
      // subscribing does not lose the message to a subscription still in
      // flight. That race is the one the thread join boundary exists to close,
      // and it must not reappear one layer down.
      if (!existing) await subscriber.subscribe(channel)

      let closed = false
      return {
        close() {
          if (closed) return
          closed = true

          listeners.delete(handler)
          if (listeners.size > 0) return

          handlers.delete(channel)
          // Nothing here listens any more. Unsubscribing is fire-and-forget:
          // a failure leaves an idle subscription, which costs a little memory
          // and delivers to nobody.
          void subscriber.unsubscribe(channel).catch((error) => onError(error, channel))
        },
      }
    },
  }
}
