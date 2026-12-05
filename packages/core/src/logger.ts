/**
 * What the runtime says about itself, and who gets to decide where it goes.
 *
 * Before this there were six hooks — `onWarning` on the runtime, three
 * different `onError` shapes on the projection worker, the lifecycle and the
 * HTTP surface, plus one each in `@praxem/redis` and `@praxem/node-ws` — and nine
 * console prefixes between them. Every message was a finished sentence, so the
 * only thing a deployment could do with one was print it or match it with a
 * regular expression.
 *
 * That is survivable while everything runs in one process. It stops being
 * survivable the moment two do: a worker that dies mid-invocation and the
 * process that takes over from it produce two lines that cannot be tied
 * together, because neither carries the invocation, the attempt, or which
 * process wrote it.
 *
 * So a record has a stable `event` you can filter on, a sentence for a human,
 * and `fields` a machine can use. The sentence is allowed to change; the event
 * name is not.
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogFields {
  /**
   * Operational metadata only. Do not put credentials, authorization headers,
   * raw prompts, request bodies, or complete domain objects here: sinks commonly
   * leave the process and retention is a deployment concern.
   *
   * Keep `event` stable and low-cardinality. Identifiers belong in fields, not
   * in the event name, so collectors can group records without creating one
   * series per invocation or user.
   */
  readonly [field: string]: unknown
}

export interface LogRecord {
  level: LogLevel
  /**
   * A stable dotted identifier: `invocation.failed`, `attempt.superseded`.
   *
   * The thing to filter, alert and count on. Prose is for people and will be
   * rewritten; this is the contract.
   */
  event: string
  /** One sentence, for a person reading a terminal. */
  message: string
  /** Everything the record knows, including whatever context it was bound to. */
  fields: LogFields
  error?: unknown
}

/**
 * Where records go. One synchronous function, so adapting pino, Winston, or an
 * OpenTelemetry Logger is a small bridge and the deployment owns the output.
 * A buffered exporter also needs its SDK registered as a lifecycle-managed
 * service so shutdown can flush it; a callback cannot honestly own that
 * lifetime.
 */
export type LogSink = (record: LogRecord) => void

/**
 * Fields, with one reserved name.
 *
 * `error` is lifted out into the record rather than serialized as a field,
 * because an `Error` is not JSON and a sink wants to decide what to do with a
 * stack. One shape for every level, so `warn` and `error` do not take arguments
 * in a different order — which is the sort of thing that silently logs a fields
 * object as an error at three in the morning.
 */
export interface LogFieldsWithError extends LogFields {
  readonly error?: unknown
}

export interface Logger {
  debug(event: string, message: string, fields?: LogFieldsWithError): void
  info(event: string, message: string, fields?: LogFieldsWithError): void
  warn(event: string, message: string, fields?: LogFieldsWithError): void
  error(event: string, message: string, fields?: LogFieldsWithError): void
  /**
   * A logger that carries these fields on everything it writes.
   *
   * The point of the whole design. The runtime binds one per invocation, so a
   * line written four frames deep inside an action still says which invocation,
   * which action, which principal and which process produced it — without any
   * of those call sites knowing they exist.
   */
  child(fields: LogFields): Logger
}

export function createLogger(sink: LogSink, base: LogFields = {}): Logger {
  // Logging observes application work. It must never become part of that
  // work's success condition: an unavailable collector or a broken adapter is
  // not a reason to retry a mutation that already happened.
  const emit = (record: LogRecord): void => {
    try {
      const result = sink(record) as unknown
      // TypeScript permits an async function where a void-returning callback is
      // expected. Contain an accidental async adapter's rejection instead of
      // turning it into an unhandled process rejection. Buffered exporters
      // still belong to a managed service whose stop hook flushes its SDK.
      if (isPromiseLike(result)) void result.catch(() => {})
    } catch {
      // There is intentionally no fallback logger here. Reporting a broken
      // sink through another sink creates a second output path and can recurse.
      // Production adapters should expose their own health through the
      // lifecycle-managed client they bridge.
    }
  }

  const write = (
    level: LogLevel,
    event: string,
    message: string,
    fields?: LogFieldsWithError,
  ): void => {
    if (!fields) {
      emit({ level, event, message, fields: base })
      return
    }
    const { error, ...rest } = fields
    emit({
      level,
      event,
      message,
      // Bound context is authoritative. A call site may add fields, but cannot
      // make a worker record claim it belongs to another invocation.
      fields: { ...rest, ...base },
      ...(error === undefined ? {} : { error }),
    })
  }

  return {
    debug: (event, message, fields) => write('debug', event, message, fields),
    info: (event, message, fields) => write('info', event, message, fields),
    warn: (event, message, fields) => write('warn', event, message, fields),
    error: (event, message, fields) => write('error', event, message, fields),
    // Merged at bind time rather than kept as a chain, so writing a record is
    // one spread however deeply the logger was derived.
    child: (fields) => createLogger(sink, { ...fields, ...base }),
  }
}

function isPromiseLike(
  value: unknown,
): value is PromiseLike<unknown> & { catch(onRejected: () => void): unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function' &&
    'catch' in value &&
    typeof value.catch === 'function'
  )
}

export interface ConsoleSinkOptions {
  /**
   * Records below this are dropped.
   *
   * Defaults to `debug` in development and `info` in production, with
   * `PRAXEM_LOG_LEVEL` overriding both — so turning up the detail on something
   * already running does not need a code change.
   */
  level?: LogLevel
  /**
   * One JSON object per line instead of a formatted sentence.
   *
   * Defaults to JSON in production and formatted everywhere else. Nobody wants
   * to read JSON in a dev terminal, and nothing can index a sentence.
   */
  json?: boolean
  /** Swappable for tests. */
  now?: () => string
}

const LEVELS = new Set(['debug', 'info', 'warn', 'error'])

/**
 * What the environment says, if it says anything.
 *
 * Read structurally rather than through `NodeJS.ProcessEnv`: this package has no
 * Node types, and a browser or a worker runtime has no `process` at all. Only
 * this opt-in helper looks — the runtime itself never reads the environment,
 * because what a deployment is should arrive as an argument.
 */
function env(name: string): string | undefined {
  const host = globalThis as { process?: { env?: Record<string, string | undefined> } }
  return host.process?.env?.[name]
}

function defaultLevel(): LogLevel {
  const configured = env('PRAXEM_LOG_LEVEL')
  if (configured && LEVELS.has(configured)) return configured as LogLevel
  return env('NODE_ENV') === 'production' ? 'info' : 'debug'
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

/**
 * The default: honest about being a console, and configured well enough that
 * most applications never replace it.
 *
 * Not a logging library and not trying to be. It exists so a runtime with no
 * configuration already does the sensible thing — everything while developing,
 * `info` and JSON in production, `PRAXEM_LOG_LEVEL` when you need to see more
 * from something already running — and so the shape of a record is visible
 * before anyone wires up a collector.
 *
 * Anything passed explicitly wins, because a default that cannot be overridden
 * is a decision rather than a default.
 */
export function consoleSink(options: ConsoleSinkOptions = {}): LogSink {
  const threshold = ORDER[options.level ?? defaultLevel()]
  const json = options.json ?? env('NODE_ENV') === 'production'
  const now = options.now ?? (() => new Date().toISOString())

  return (record) => {
    if (ORDER[record.level] < threshold) return

    if (json) {
      // `error` is not JSON-serializable, so it is reduced to what a collector
      // can actually index. A stack that vanishes silently is worse than one
      // that is obviously truncated.
      const { error, ...rest } = record
      console.log(
        safeJson({
          time: now(),
          ...rest,
          ...(error === undefined ? {} : { error: describe(error) }),
        }),
      )
      return
    }

    const fields = Object.entries(record.fields)
      .map(([key, value]) => `${key}=${format(value)}`)
      .join(' ')

    const line = `[praxem] ${record.event} ${record.message}${fields ? ` | ${fields}` : ''}`
    const emit =
      record.level === 'error'
        ? console.error
        : record.level === 'warn'
          ? console.warn
          : console.info

    if (record.error === undefined) emit(line)
    else emit(line, record.error)
  }
}

/** Drops everything. What a test wants, said out loud rather than `() => {}`. */
export const silentSink: LogSink = () => {}

function format(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined || typeof value !== 'object') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return '[unserializable]'
  }
}

/**
 * JSON logging has to accept the values TypeScript cannot police at a trust
 * boundary: circular objects, bigint values, symbols and hostile `toJSON`
 * implementations. A diagnostic field must not take the process down.
 */
function safeJson(value: unknown): string {
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(value, (_key, current: unknown) => {
      if (typeof current === 'bigint') return current.toString()
      if (typeof current === 'symbol') return current.toString()
      if (typeof current !== 'object' || current === null) return current
      if (seen.has(current)) return '[circular]'
      seen.add(current)
      return current
    })
  } catch {
    return JSON.stringify({
      level: 'error',
      event: 'logging.serialization-failed',
      message: 'A log record could not be serialized.',
    })
  }
}

function describe(error: unknown): { message: string; stack?: string; name?: string } {
  if (error instanceof Error) {
    return {
      message: error.message,
      ...(error.stack === undefined ? {} : { stack: error.stack }),
      name: error.name,
    }
  }
  return { message: String(error) }
}
