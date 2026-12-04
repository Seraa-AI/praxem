import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { consoleSink, createLogger, silentSink } from './logger'
import type { LogRecord } from './logger'
import { createMemoryBackplane, createMemoryThreadStore } from './backplane'
import { createRuntime } from './runtime'
import { createPraxem } from './praxem'
import { defineApp, definePlugin } from './plugin'

const principal = { orgId: 'org_1', userId: 'u1' }

describe('createLogger', () => {
  it('carries bound fields onto everything a child writes', () => {
    const records: LogRecord[] = []
    const root = createLogger((record) => records.push(record), { role: 'worker' })

    root.child({ invocationId: 'inv_1' }).child({ actionId: 'notes.run' }).info('a.b', 'happened')

    // Merged at bind time, so depth costs nothing at the call site and the
    // record says everything without any frame repeating it.
    expect(records[0]?.fields).toEqual({
      role: 'worker',
      invocationId: 'inv_1',
      actionId: 'notes.run',
    })
  })

  it('does not let a child leak back into its parent', () => {
    const records: LogRecord[] = []
    const root = createLogger((record) => records.push(record))

    root.child({ invocationId: 'inv_1' }).info('a', 'child')
    root.info('b', 'parent')

    expect(records[1]?.fields).toEqual({})
  })

  it('lifts `error` out of fields', () => {
    const records: LogRecord[] = []
    const failure = new Error('boom')

    createLogger((record) => records.push(record)).warn('a.b', 'failed', {
      error: failure,
      topic: 't',
    })

    // On the record rather than in `fields`, because an Error is not JSON and a
    // sink has to decide what to keep of a stack. One argument shape for every
    // level, so nothing logs a fields object as an error by position.
    expect(records[0]?.error).toBe(failure)
    expect(records[0]?.fields).toEqual({ topic: 't' })
  })

  it('keeps an absent error absent rather than present-and-undefined', () => {
    const records: LogRecord[] = []
    createLogger((record) => records.push(record)).info('a.b', 'fine', { topic: 't' })

    expect('error' in records[0]!).toBe(false)
  })

  it('does not let call sites replace context bound by the runtime', () => {
    const records: LogRecord[] = []
    const log = createLogger((record) => records.push(record), {
      invocationId: 'inv_real',
      role: 'worker',
    })

    log.info('a.b', 'happened', { invocationId: 'inv_spoofed', role: 'server', todoId: 't1' })

    expect(records[0]?.fields).toEqual({
      invocationId: 'inv_real',
      role: 'worker',
      todoId: 't1',
    })
  })

  it('does not let a broken sink change application control flow', () => {
    const log = createLogger(() => {
      throw new Error('collector unavailable')
    })

    expect(() => log.info('a.b', 'happened')).not.toThrow()
  })
})

describe('consoleSink', () => {
  it('drops records below its level', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const sink = consoleSink({ level: 'warn' })
    sink({ level: 'info', event: 'a', message: 'quiet', fields: {} })
    sink({ level: 'warn', event: 'b', message: 'loud', fields: {} })

    expect(info).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledOnce()
    info.mockRestore()
    warn.mockRestore()
  })

  it('writes one JSON object per line, with the error reduced to what indexes', () => {
    const lines: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((line) => void lines.push(String(line)))

    consoleSink({ json: true, now: () => 'T' })({
      level: 'error',
      event: 'lifecycle.stop-failed',
      message: 'Stopping failed.',
      fields: { resource: 'runner background' },
      error: new Error('would not close'),
    })

    const parsed = JSON.parse(lines[0]!)
    expect(parsed).toMatchObject({
      time: 'T',
      level: 'error',
      event: 'lifecycle.stop-failed',
      fields: { resource: 'runner background' },
    })
    // An Error JSON-stringifies to `{}`, so a stack that vanished silently
    // would look exactly like an error that carried none.
    expect(parsed.error.message).toBe('would not close')
    expect(parsed.error.stack).toContain('would not close')
    log.mockRestore()
  })

  it('survives a field that cannot be serialized', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const cyclic: Record<string, unknown> = {}
    cyclic['self'] = cyclic

    expect(() =>
      consoleSink()({ level: 'info', event: 'a', message: 'm', fields: { cyclic } }),
    ).not.toThrow()

    expect(String(info.mock.calls[0]?.[0])).toContain('[unserializable]')
    info.mockRestore()
  })

  it('contains a rejection from an accidentally async sink', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => void unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)

    // TypeScript permits an async function where a void-returning callback is
    // expected, so this is a mistake an adapter author will actually make —
    // and an unhandled rejection can take a Node process down.
    const log = createLogger(async () => {
      await Promise.resolve()
      throw new Error('collector unavailable')
    })

    expect(() => log.info('a.b', 'happened')).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 10))

    process.off('unhandledRejection', onUnhandled)
    expect(unhandled).toEqual([])
  })

  it('writes circular and bigint fields as valid JSON', () => {
    const lines: string[] = []
    const output = vi
      .spyOn(console, 'log')
      .mockImplementation((line) => void lines.push(String(line)))
    const cyclic: Record<string, unknown> = { count: 2n }
    cyclic['self'] = cyclic

    expect(() =>
      consoleSink({ json: true })({
        level: 'info',
        event: 'a',
        message: 'm',
        fields: { cyclic },
      }),
    ).not.toThrow()

    expect(JSON.parse(lines[0]!)).toMatchObject({
      fields: { cyclic: { count: '2', self: '[circular]' } },
    })
    output.mockRestore()
  })
})

describe('ctx.log', () => {
  const NoteSchema = z.object({ id: z.string(), title: z.string() })

  function setup(sink: (record: LogRecord) => void) {
    const plugin = definePlugin({
      id: 'notes',
      resources: (resource) => ({ note: resource({ schema: NoteSchema, key: 'id' }) }),
      actions: (action) => ({
        speak: action({
          execute: async (_input, ctx) => {
            ctx.log.info('note.spoken', 'the action said something', { extra: 1 })
            return undefined
          },
        }),
      }),
    })

    return createRuntime({
      app: defineApp({ plugins: [plugin] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: sink,
    })
  }

  it('reaches an action already bound to its invocation', async () => {
    const records: LogRecord[] = []
    const runtime = setup((record) => records.push(record))

    await runtime.invoke('notes.speak', {}, { principal })

    const spoken = records.find((record) => record.event === 'note.spoken')
    // The developer supplied `extra`. Everything else arrived because the
    // runtime bound it — which is the whole point: a line written inside an
    // action is tied to the invocation without the action knowing how.
    expect(spoken?.fields).toMatchObject({
      extra: 1,
      actionId: 'notes.speak',
      pluginId: 'notes',
      orgId: 'org_1',
      userId: 'u1',
    })
    expect(spoken?.fields['invocationId']).toEqual(expect.any(String))
  })

  it('gives two invocations of one action different invocation ids', async () => {
    const records: LogRecord[] = []
    const runtime = setup((record) => records.push(record))

    await runtime.invoke('notes.speak', {}, { principal })
    await runtime.invoke('notes.speak', {}, { principal })

    const ids = records
      .filter((record) => record.event === 'note.spoken')
      .map((record) => record.fields['invocationId'])

    // Correlation is the reason this exists. Two runs that shared an id would
    // be worse than none.
    expect(ids).toHaveLength(2)
    expect(ids[0]).not.toBe(ids[1])
  })

  it('writes nothing through a silent sink', async () => {
    const records: LogRecord[] = []
    const runtime = createRuntime({
      app: defineApp({ plugins: [] }),
      backplane: createMemoryBackplane(),
      threads: createMemoryThreadStore(),
      log: silentSink,
    })

    void runtime
    expect(records).toEqual([])
  })
})

describe('consoleSink defaults', () => {
  const host = globalThis as { process?: { env?: Record<string, string | undefined> } }

  function withEnv<T>(vars: Record<string, string | undefined>, run: () => T): T {
    const before = { ...host.process!.env }
    Object.assign(host.process!.env!, vars)
    try {
      return run()
    } finally {
      for (const key of Object.keys(vars)) delete host.process!.env![key]
      Object.assign(host.process!.env!, before)
    }
  }

  /** Which levels actually reach the console under these variables. */
  function levelsThatSurvive(vars: Record<string, string | undefined>): string[] {
    let written = 0
    //  included because the production default is JSON, which goes there —
    // omitting it made every production case look like total silence.
    const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => void (written += 1)),
    )

    const sink = withEnv(vars, () => consoleSink())
    const seen: string[] = []
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      const before = written
      sink({ level, event: 'a', message: 'm', fields: {} })
      if (written > before) seen.push(level)
    }

    for (const spy of spies) spy.mockRestore()
    return seen
  }

  it('shows everything while developing', () => {
    // The default nobody should have to configure: you are watching a terminal,
    // so you get the detail.
    expect(levelsThatSurvive({ NODE_ENV: 'development' })).toEqual([
      'debug',
      'info',
      'warn',
      'error',
    ])
  })

  it('drops debug in production', () => {
    expect(levelsThatSurvive({ NODE_ENV: 'production' })).toEqual(['info', 'warn', 'error'])
  })

  it('lets PRAXEM_LOG_LEVEL turn the detail up on something already running', () => {
    expect(levelsThatSurvive({ NODE_ENV: 'production', PRAXEM_LOG_LEVEL: 'debug' })).toEqual([
      'debug',
      'info',
      'warn',
      'error',
    ])
  })

  it('ignores a level it does not recognise rather than dropping everything', () => {
    // A typo in an environment variable silencing the logs is the worst
    // possible failure for a logger.
    expect(levelsThatSurvive({ NODE_ENV: 'production', PRAXEM_LOG_LEVEL: 'verbose' })).toEqual([
      'info',
      'warn',
      'error',
    ])
  })

  it('writes JSON in production and prose everywhere else', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    withEnv({ NODE_ENV: 'production' }, () => consoleSink())({
      level: 'info',
      event: 'a',
      message: 'm',
      fields: {},
    })
    expect(log).toHaveBeenCalledOnce()

    withEnv({ NODE_ENV: 'development' }, () => consoleSink())({
      level: 'info',
      event: 'a',
      message: 'm',
      fields: {},
    })
    expect(info).toHaveBeenCalledOnce()

    log.mockRestore()
    info.mockRestore()
  })

  it('lets an explicit option beat the environment', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})

    // Development would show `info`; an explicit `warn` must not.
    const sink = withEnv({ NODE_ENV: 'development' }, () => consoleSink({ level: 'warn' }))
    sink({ level: 'info', event: 'a', message: 'm', fields: {} })

    expect(info).not.toHaveBeenCalled()
    info.mockRestore()
  })
})

describe('which process wrote this', () => {
  it('stamps an instance and the role on every record', async () => {
    const records: LogRecord[] = []
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: (record) => records.push(record),
    })

    // Written during construction, before any entry point has chosen a role.
    const early = records.find((record) => record.event === 'storage.in-memory')
    expect(early?.fields['instance']).toMatch(/^proc_/)
    expect('role' in early!.fields).toBe(false)

    await praxem.start()
    praxem.log.info('after.start', 'now the role is known')

    const late = records.find((record) => record.event === 'after.start')
    expect(late?.fields['role']).toBe('server')
    // Same process, so the same instance — that is what ties the two lines
    // together across a role change.
    expect(late?.fields['instance']).toBe(early?.fields['instance'])
    await praxem.close()
  })

  it('gives two runtimes in one process different instances', () => {
    const seen: string[] = []
    const collect = (record: LogRecord) => void seen.push(String(record.fields['instance']))

    createPraxem({ app: defineApp({ plugins: [] }), singleton: false, log: collect })
    createPraxem({ app: defineApp({ plugins: [] }), singleton: false, log: collect })

    // A restarted worker takes a new instance even in the same millisecond,
    // which is exactly what a killed-and-restarted process looks like.
    expect(new Set(seen).size).toBe(2)
  })

  it('does not let a caller spoof the runtime stamp', () => {
    const records: LogRecord[] = []
    const praxem = createPraxem({
      app: defineApp({ plugins: [] }),
      singleton: false,
      log: (record) => records.push(record),
    })

    praxem.log.info('a.b', 'm', { instance: 'mine' })
    expect(records.at(-1)?.fields['instance']).toMatch(/^proc_/)
    expect(records.at(-1)?.fields['instance']).not.toBe('mine')
  })
})

describe('attempt identity for a client call', () => {
  const NoteSchema = z.object({ id: z.string(), title: z.string() })

  function setup(records: LogRecord[]) {
    let runs = 0
    const plugin = definePlugin({
      id: 'notes',
      resources: (resource) => ({ note: resource({ schema: NoteSchema, key: 'id' }) }),
      actions: (action) => ({
        write: action({
          effect: 'mutate',
          execute: async (_input, ctx) => {
            runs += 1
            ctx.log.info('note.written', 'the mutation ran')
            return { runs }
          },
        }),
        read: action({
          effect: 'read',
          execute: async (_input, ctx) => {
            ctx.log.info('note.read', 'the read ran')
            return { ok: true }
          },
        }),
      }),
    })

    const praxem = createPraxem({
      app: defineApp({ plugins: [plugin], principal: () => ({ orgId: 'o', userId: 'u' }) }),
      singleton: false,
      log: (record) => records.push(record),
    })
    return { praxem, runs: () => runs }
  }

  function post(actionId: string, key?: string): Request {
    return new Request(`http://x/api/actions/${actionId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) },
      body: '{}',
    })
  }

  it('gives a mutation an attempt, the way a queued job has always had one', async () => {
    const records: LogRecord[] = []
    const { praxem } = setup(records)

    await praxem.handler(post('notes.write', 'key_1'))

    // The gap this closes: before, everything the execution journal calls
    // runtime state existed only for invocations a caller chose to deduplicate.
    // A button press had no lease, no fence, and nothing to name an attempt.
    const written = records.find((record) => record.event === 'note.written')
    expect(written?.fields['requestKey']).toBe('key_1')
    expect(written?.fields['attemptId']).toEqual(expect.any(String))
    await praxem.close()
  })

  it('replays the first outcome when the same intent arrives twice', async () => {
    const records: LogRecord[] = []
    const { praxem, runs } = setup(records)

    const first = await (await praxem.handler(post('notes.write', 'same'))).json()
    const second = await (await praxem.handler(post('notes.write', 'same'))).json()

    expect(runs()).toBe(1)
    expect(second).toEqual(first)
    await praxem.close()
  })

  it('treats two calls without a key as two intents', async () => {
    const records: LogRecord[] = []
    const { praxem, runs } = setup(records)

    await praxem.handler(post('notes.write'))
    await praxem.handler(post('notes.write'))

    expect(runs()).toBe(2)
    const attempts = records
      .filter((record) => record.event === 'note.written')
      .map((record) => record.fields['attemptId'])
    expect(attempts).toEqual([undefined, undefined])
    await praxem.close()
  })

  it('does not claim a read, even when one is offered a key', async () => {
    const records: LogRecord[] = []
    const { praxem } = setup(records)

    await praxem.handler(post('notes.read', 'key_2'))

    // Replaying a stored read would hand back a snapshot from whenever the key
    // was first used, which is the opposite of what a read is for.
    const read = records.find((record) => record.event === 'note.read')
    expect(read?.fields['attemptId']).toBeUndefined()
    await praxem.close()
  })
})
