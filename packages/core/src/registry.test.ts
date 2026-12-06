import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineAction } from './action'
import type { LogRecord } from './logger'
import { defineApp, definePlugin } from './plugin'
import type { AnyPlugin } from './plugin'
import { createPraxem, memoryStorage } from './praxem'

function appWith(...actions: string[]) {
  const plugins: AnyPlugin[] = actions.map((id) =>
    definePlugin({
      id,
      actions: { run: defineAction({ output: z.literal(true), execute: () => true }) },
    }),
  )
  return defineApp({ plugins })
}

describe('reusing a cached runtime', () => {
  it('warns, naming the actions, when a cached runtime predates the app asking for it', async () => {
    const records: LogRecord[] = []
    const log = (record: LogRecord) => void records.push(record)
    const running = createPraxem({
      app: appWith('notes'),
      singleton: 'stale',
      storage: memoryStorage(),
      log,
    })

    const reused = createPraxem({
      app: appWith('notes', 'tags'),
      singleton: 'stale',
      storage: memoryStorage(),
      log,
    })

    expect(reused).toBe(running)
    const warning = records.find((record) => record.event === 'runtime.stale-app')
    expect(warning?.message).toMatch(/tags\.run/)
    expect(warning?.message).toMatch(/Restart the dev server/)
    await running.close()
  })

  it('stays quiet when the app asking has nothing the runtime lacks', async () => {
    const records: LogRecord[] = []
    const log = (record: LogRecord) => void records.push(record)
    const running = createPraxem({
      app: appWith('notes'),
      singleton: 'same',
      storage: memoryStorage(),
      log,
    })
    createPraxem({ app: appWith('notes'), singleton: 'same', storage: memoryStorage(), log })
    expect(records.some((record) => record.event === 'runtime.stale-app')).toBe(false)
    await running.close()
  })
})
