import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common'
import { createNotesPraxem } from '@praxem-examples/notes/server'
import type { NotesApp } from '@praxem-examples/notes/server'
import { createCaller, type Praxem } from '@praxem/core'
import { PRAXEM, PraxemModule } from '@praxem/nest'

// Injection tokens are named with @Inject throughout. tsx and vitest compile
// with esbuild, which does not emit the decorator metadata Nest would
// otherwise read the constructor's types from.

/** One of your own services, calling a Praxem action through the same rules as any caller. */
@Injectable()
export class NoteStats {
  // Typed by the app it runs, so a caller knows every action's id, input and output.
  constructor(@Inject(PRAXEM) private readonly praxem: Praxem<NotesApp>) {}

  async summary() {
    const caller = createCaller(this.praxem.runtime, { orgId: 'demo', userId: 'demo' })
    const all = await caller.actions.notes.list(undefined)
    return { total: all.length, open: all.filter((note) => !note.done).length }
  }
}

/** And one of your own controllers, beside Praxem's routes. */
@Controller('stats')
export class StatsController {
  constructor(@Inject(NoteStats) private readonly stats: NoteStats) {}

  @Get()
  get() {
    return this.stats.summary()
  }
}

@Module({
  // Serves /api and the /_ai socket, starts the runtime with the app and
  // closes it on shutdown, and exports it as PRAXEM.
  imports: [PraxemModule.forRoot({ praxem: createNotesPraxem })],
  controllers: [StatsController],
  providers: [NoteStats],
})
export class AppModule {}
