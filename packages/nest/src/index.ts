import type {
  DynamicModule,
  FactoryProvider,
  OnApplicationShutdown,
  OnModuleInit,
  Provider,
} from '@nestjs/common'
import { HttpAdapterHost } from '@nestjs/core'
import type { Praxem, ProcessRole } from '@praxem/core'
import {
  attachNodeSockets,
  createNodeMiddleware,
  type NodeWebSocketAdapter,
  type NodeWebSocketOptions,
} from '@praxem/node-ws'

/**
 * Inject the runtime into your own providers:
 *
 * ```ts
 * constructor(@Inject(PRAXEM) private readonly praxem: Praxem) {}
 * ```
 */
export const PRAXEM = Symbol.for('@praxem/nest:runtime')

/** How the runtime is served, whichever way it is built. */
export interface PraxemHostOptions {
  /**
   * Where Praxem's routes are served. Pass the same value as
   * `createPraxem({ prefix })`; both default to `'/api'`.
   */
  prefix?: string
  /**
   * What this process is. `'combined'`, the default, serves and runs the
   * app's local jobs. `'server'` only serves, for a deployment with a
   * separate worker. Pass `false` to start the runtime yourself.
   */
  role?: Extract<ProcessRole, 'combined' | 'server'> | false
  /** Passed to `attachNodeSockets`: the socket path, frame limits, session revalidation. */
  sockets?: NodeWebSocketOptions
}

export interface PraxemModuleOptions extends PraxemHostOptions {
  /**
   * The runtime, or a function returning it. A function is called once, when
   * Nest builds the module, and may be async.
   */
  praxem: Praxem | (() => Praxem | Promise<Praxem>)
}

export interface PraxemModuleAsyncOptions extends PraxemHostOptions {
  /** Modules whose providers the factory injects. */
  imports?: DynamicModule['imports']
  /** Providers handed to `useFactory`, in order. */
  inject?: FactoryProvider<Praxem>['inject']
  /** Builds the runtime from the injected providers. Called once, and may be async. */
  useFactory: FactoryProvider<Praxem | Promise<Praxem>>['useFactory']
}

/**
 * Starts the runtime with the module, serves it from Nest's HTTP server, and
 * closes it on shutdown. Created by a factory, so the package needs no
 * decorators and no `reflect-metadata` of its own.
 */
class PraxemHost implements OnModuleInit, OnApplicationShutdown {
  private sockets: NodeWebSocketAdapter | undefined

  constructor(
    private readonly praxem: Praxem,
    private readonly host: HttpAdapterHost,
    private readonly options: PraxemHostOptions,
  ) {}

  async onModuleInit(): Promise<void> {
    const role = this.options.role ?? 'combined'
    if (role === 'combined') await this.praxem.startCombined()
    else if (role === 'server') await this.praxem.start()

    const adapter = this.host.httpAdapter
    // No HTTP adapter: a standalone application context, such as a worker
    // built with `NestFactory.createApplicationContext`. It runs jobs and
    // serves nothing.
    if (!adapter) return

    const prefix = this.options.prefix ?? '/api'
    // Registered on the underlying Express app while Nest initialises: after
    // its body parser, which Praxem copes with, and before its not-found
    // handler, which would otherwise answer first.
    adapter.use(prefix, createNodeMiddleware(this.praxem.handler, { prefix }))

    this.sockets = attachNodeSockets(this.praxem, this.options.sockets)
    this.sockets.attach(adapter.getHttpServer())
  }

  async onApplicationShutdown(): Promise<void> {
    this.sockets?.close()
    this.sockets = undefined
    await this.praxem.close()
  }
}

const HOST = Symbol.for('@praxem/nest:host')

/**
 * Praxem in a Nest application (Express platform).
 *
 * ```ts
 * @Module({ imports: [PraxemModule.forRoot({ praxem })] })
 * export class AppModule {}
 * ```
 *
 * The routes are served under `prefix`, the socket upgrade is taken on Nest's
 * own HTTP server, and the runtime starts and stops with the module. The
 * runtime is exported as `PRAXEM` for your providers to inject. Global, so it
 * is imported once.
 */
export class PraxemModule {
  static forRoot(options: PraxemModuleOptions): DynamicModule {
    return module(
      {
        provide: PRAXEM,
        useFactory: async () =>
          typeof options.praxem === 'function' ? await options.praxem() : options.praxem,
      },
      options,
    )
  }

  /**
   * The runtime built from your own providers, such as a database client or
   * signing keys the application already holds:
   *
   * ```ts
   * PraxemModule.forRootAsync({
   *   inject: [PrismaService],
   *   useFactory: (prisma: PrismaService) => createPraxem({ app: app(prisma), ... }),
   * })
   * ```
   *
   * A test that overrides one of those providers changes the runtime with it.
   */
  static forRootAsync(options: PraxemModuleAsyncOptions): DynamicModule {
    return {
      ...module(
        { provide: PRAXEM, inject: options.inject ?? [], useFactory: options.useFactory },
        options,
      ),
      imports: options.imports ?? [],
    }
  }
}

function module(runtime: Provider, options: PraxemHostOptions): DynamicModule {
  const host: Provider = {
    provide: HOST,
    inject: [PRAXEM, HttpAdapterHost],
    useFactory: (praxem: Praxem, adapterHost: HttpAdapterHost) =>
      new PraxemHost(praxem, adapterHost, options),
  }
  return { module: PraxemModule, global: true, providers: [runtime, host], exports: [PRAXEM] }
}
