import { fileURLToPath } from 'node:url'
import { Inject, Injectable, Module, type OnModuleInit } from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import express from 'express'

/**
 * Serves the React client from the same Nest server: Vite's middleware in
 * development, the built files in production.
 *
 * Registered while Nest initialises (`onModuleInit`), as PraxemModule is,
 * because Nest adds its not-found handler at the end of `init()`. Middleware
 * added after that never runs.
 */
@Injectable()
class ClientHost implements OnModuleInit {
  constructor(@Inject(HttpAdapterHost) private readonly host: HttpAdapterHost) {}

  async onModuleInit() {
    const adapter = this.host.httpAdapter
    if (process.env.NODE_ENV === 'production') {
      const dist = fileURLToPath(new URL('../dist', import.meta.url))
      adapter.use(express.static(dist))
      adapter.use((request: express.Request, response: express.Response, next: () => void) =>
        request.method === 'GET' ? response.sendFile('index.html', { root: dist }) : next(),
      )
      return
    }
    const { createServer } = await import('vite')
    const vite = await createServer({
      root: fileURLToPath(new URL('..', import.meta.url)),
      // Hot reload on Nest's own server, beside the /_ai socket.
      server: { middlewareMode: true, hmr: { server: adapter.getHttpServer() } },
      appType: 'spa',
    })
    adapter.use(vite.middlewares)
  }
}

@Module({ providers: [ClientHost] })
export class ClientModule {}
