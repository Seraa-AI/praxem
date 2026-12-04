import { describe, expect, it } from 'vitest'
import { SOCKET_CLOSE, encodeFrame } from '@praxem/protocol'
import type { ClientFrame, ServerFrame } from '@praxem/protocol'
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

  it('refuses to queue past its limit while the socket is down', async () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      maxPendingFrames: 2,
    })
    const stop: ClientFrame = { t: 'thread.stop', threadId: 't1' }

    transport.send(stop)
    transport.send(stop)
    expect(() => transport.send(stop)).toThrow(/2 frames are already waiting/)

    // Being accepted flushes the queue, after which sending works again.
    opened[0]?.open()
    await Promise.resolve()
    opened[0]?.receive({ t: 'welcome', v: 1 })
    expect(opened[0]?.sent).toHaveLength(3) // hello, then the two queued
    transport.send(stop)
    expect(opened[0]?.sent).toHaveLength(4)
  })
})

describe('websocket transport hello', () => {
  // Built rather than `new CloseEvent`: Node only has that global from v23,
  // and the transport reads nothing but the code.
  const closeWith = (socket: FakeSocket | undefined, code: number) =>
    socket?.onclose?.(Object.assign(new Event('close'), { code, reason: '', wasClean: true }))
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('says hello with the token, and is open only once the server welcomes it', async () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      token: async () => 'jwt.abc',
    })
    transport.send({ t: 'thread.stop', threadId: 't1' })
    opened[0]?.open()
    await settle()

    // Connected, not yet accepted: only hello has gone.
    expect(transport.status).toBe('connecting')
    expect(opened[0]?.sent).toEqual([encodeFrame({ t: 'hello', v: 1, token: 'jwt.abc' })])

    opened[0]?.receive({ t: 'welcome', v: 1 })
    expect(transport.status).toBe('open')
    expect(opened[0]?.sent).toHaveLength(2)
  })

  it.each([
    ['unauthorized', SOCKET_CLOSE.unauthorized],
    ['incompatible', SOCKET_CLOSE.incompatible],
  ] as const)('stops as %s when refused, instead of reconnecting forever', async (status, code) => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      retryDelays: [0],
    })
    transport.connect()
    opened[0]?.open()
    closeWith(opened[0], code)
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(transport.status).toBe(status)
    expect(opened).toHaveLength(1)

    // Sending does not reopen it either: a join from a component mounting
    // later would otherwise start the same refused loop.
    transport.send({ t: 'thread.stop', threadId: 't1' })
    expect(opened).toHaveLength(1)

    // Until the app says something changed.
    transport.reconnect?.()
    expect(opened).toHaveLength(2)
  })

  it('reconnects after the session ended, asking for a fresh token', async () => {
    opened.length = 0
    let issued = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      retryDelays: [0],
      token: () => `token-${++issued}`,
    })
    transport.connect()
    opened[0]?.open()
    await settle()
    opened[0]?.receive({ t: 'welcome', v: 1 })
    closeWith(opened[0], SOCKET_CLOSE.sessionEnded)
    await new Promise((resolve) => setTimeout(resolve, 20))
    opened[1]?.open()
    await settle()

    expect(opened[1]?.sent).toEqual([encodeFrame({ t: 'hello', v: 1, token: 'token-2' })])
  })

  it('stops as unauthorized when the token cannot be had', async () => {
    opened.length = 0
    const transport = websocketTransport('ws://test/_ai', {
      WebSocketImpl: FakeSocket,
      token: () => {
        throw new Error('refresh failed')
      },
      onError: () => {},
    })
    transport.connect()
    opened[0]?.open()
    await settle()

    expect(transport.status).toBe('unauthorized')
    expect(opened[0]?.closed).toBe(true)
    expect(opened[0]?.sent).toEqual([])
  })
})
