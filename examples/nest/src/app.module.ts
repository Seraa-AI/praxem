import { Controller, Get, Inject, Injectable, Module } from '@nestjs/common'
import { createNotesNoda } from '@noda-examples/notes/server'
import type { NotesApp } from '@noda-examples/notes/server'
import { createCaller, type Noda } from '@praxem/core'
import { NODA, NodaModule } from '@praxem/nest'

// Injection tokens are named with @Inject throughout. tsx and vitest compile
// with esbuild, which does not emit the decorator metadata Nest would
// otherwise read the constructor's types from.

/** One of your own services, calling a Noda action through the same rules as any caller. */
@Injectable()
export class NoteStats {
  constructor(@Inject(NODA) private readonly noda: Noda) {}

  async summary() {
    // Typed by the app, as a client is: the id, the input and the output.
    const caller = createCaller<NotesApp>(this.noda.runtime, { orgId: 'demo', userId: 'demo' })
    const all = await caller.actions.notes.list(undefined)
    return { total: all.length, open: all.filter((note) => !note.done).length }
  }
}

/** And one of your own controllers, beside Noda's routes. */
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
  // closes it on shutdown, and exports it as NODA.
  imports: [NodaModule.forRoot({ noda: createNotesNoda })],
  controllers: [StatsController],
  providers: [NoteStats],
})
export class AppModule {}
