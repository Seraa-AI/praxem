import { describe, expect, it } from 'vitest'
import { encodeFrame } from '@noda/protocol'
import type { ClientFrame, ServerFrame } from '@noda/protocol'
import { websocketTransport } from './transport'
import type { WebSocketLike } from './transport'

/** Every socket the transport opens, driven by the test. */
const opened: FakeSocket[] = []

class FakeSocket implements WebSocketLike {
  onopen: ((event: Event) => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  readonly sent: string[] = []
  closed = false

  constructor(readonly url: string) {
    opened.push(this)
  }
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.closed = true
  }
  open(): void {
    this.onopen?.(new Event('open'))
  }
  receive(frame: ServerFrame): void {
    this.onmessage?.(new MessageEvent('message', { data: encodeFrame(frame) }))
  }
}

describe('websocket transport reconnect', () => {
  it('replaces the socket, and the old one can no longer deliver anything', () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', { WebSocketImpl: FakeSocket })
    const received: ServerFrame[] = []
    transport.onFrame((frame) => received.push(frame))

    transport.connect()
    const first = opened[0]
    first?.open()
    transport.reconnect?.()

    expect(first?.closed).toBe(true)
    expect(opened).toHaveLength(2)
    // A frame from the previous session after the switch is not delivered.
    first?.receive({ t: 'topic.ready', topic: 'resource/note/secret' })
    expect(received).toEqual([])
  })

  it('does not send what was queued under the previous session', () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', { WebSocketImpl: FakeSocket })

    transport.send({ t: 'topic.join', topic: 'thread/old' }) // queued: nothing is open yet
    transport.reconnect?.()
    opened.at(-1)?.open()

    expect(opened.flatMap((socket) => socket.sent)).toEqual([])
  })
})

describe('websocket transport bounds', () => {
  it('drops a malformed frame and reports it, and keeps delivering', () => {
    opened.length = 0
    const errors: Error[] = []
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      onError: (error) => errors.push(error),
    })
    const received: ServerFrame[] = []
    transport.onFrame((frame) => received.push(frame))
    transport.connect()
    const socket = opened[0]
    socket?.open()

    socket?.onmessage?.(new MessageEvent('message', { data: '{"t":"resource.updated"}' }))
    socket?.receive({ t: 'topic.ready', topic: 'thread/t1' })

    expect(errors.map((error) => error.message)).toEqual([
      'Malformed frame: "resource" must be an object',
    ])
    expect(received).toEqual([{ t: 'topic.ready', topic: 'thread/t1' }])
  })

  it('refuses to queue past its limit while the socket is down', () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      maxPendingFrames: 2,
    })
    const stop: ClientFrame = { t: 'thread.stop', threadId: 't1' }

    transport.send(stop)
    transport.send(stop)
    expect(() => transport.send(stop)).toThrow(/2 frames are already waiting/)

    // Opening flushes the queue, after which sending works again.
    opened[0]?.open()
    expect(opened[0]?.sent).toHaveLength(2)
    transport.send(stop)
    expect(opened[0]?.sent).toHaveLength(3)
  })
})
