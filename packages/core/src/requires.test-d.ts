/**
 * Type-level acceptance for `requires`: a plugin names the shape of each service
 * it uses, reads it typed on `ctx.services`, and an app that cannot provide it
 * does not compile. Every negative is a `@ts-expect-error`, so a check that
 * stops firing fails the build.
 */
import { z } from 'zod'
// Through the package's index, so a dropped export fails here.
import { defineApp, definePlugin, defineService, service } from './index'
import type {
  AnyPlugin,
  Middleware,
  PluginFacilities,
  RequirementRecord,
  Service,
  ServiceBindings,
  ServiceRequirement,
  ServiceValues,
} from './index'

interface Analytics {
  capture(event: string, properties?: Record<string, unknown>): void
}

interface FileStore {
  put(key: string, body: string): Promise<void>
}

/** Wider than `Analytics`, the way a vendor client is. */
interface PostHogLike extends Analytics {
  shutdown(): Promise<void>
}

const posthog = defineService({
  name: 'posthog',
  start: (): PostHogLike => ({ capture: () => {}, shutdown: async () => {} }),
})
const s3 = defineService({
  name: 's3',
  start: (): FileStore => ({ put: async () => {} }),
})
const counter = defineService({ name: 'counter', start: () => 1 })

const billing = definePlugin({
  id: 'billing',
  requires: { analytics: service<Analytics>(), files: service<FileStore>() },
  actions: (action) => ({
    pay: action({
      input: z.object({ invoiceId: z.string() }),
      execute: async (input, ctx) => {
        ctx.services.analytics.capture('paid', { invoiceId: input.invoiceId })
        await ctx.services.files.put(input.invoiceId, 'receipt')
        // @ts-expect-error a plugin's interface, not the vendor client behind it
        await ctx.services.analytics.shutdown()
        // @ts-expect-error only what the plugin declared is on ctx.services
        void ctx.services.mail
      },
    }),
  }),
  middleware: [
    async (ctx, next) => {
      ctx.services.analytics.capture('billing.called')
      return next()
    },
  ],
})

// A vendor client wider than the interface fits it.
defineApp({ plugins: [billing], services: { analytics: posthog, files: s3 } })

// Extra services beyond what plugins need are the app's own business.
defineApp({ plugins: [billing], services: { analytics: posthog, files: s3, counter } })

// @ts-expect-error an app that opens nothing cannot install a plugin that needs something
defineApp({ plugins: [billing] })

// @ts-expect-error one of the two is missing
defineApp({ plugins: [billing], services: { analytics: posthog } })

defineApp({
  plugins: [billing],
  // @ts-expect-error a number is not Analytics
  services: { analytics: counter, files: s3 },
})

// Two plugins needing the same key with compatible shapes share one service.
const audit = definePlugin({
  id: 'audit',
  requires: { analytics: service<Analytics>() },
  actions: (action) => ({
    record: action({ execute: (_input, ctx) => ctx.services.analytics.capture('audited') }),
  }),
})
defineApp({ plugins: [billing, audit], services: { analytics: posthog, files: s3 } })

// `requires` adds to what a store asks for; it does not replace it.
const ledger = definePlugin({
  id: 'ledger',
  store: (services: { counter: Service<number> }) => {
    void services
    return () => ({})
  },
  requires: { files: service<FileStore>() },
})
defineApp({ plugins: [ledger], services: { counter, files: s3 } })
// @ts-expect-error the store's own requirement is still checked
defineApp({ plugins: [ledger], services: { files: s3 } })

// A plugin whose type widened asks for nothing at compile time; `defineApp`
// checks it at boot instead.
const widened: AnyPlugin = billing
defineApp({ plugins: [widened] })

// A plugin that requires nothing has no `ctx.services` at all, as it has no
// `store` without one. (This also holds on a build without `requires`; it is
// here to catch `services` widening to an index signature.)
const plainPlugin = definePlugin({
  id: 'plain',
  actions: (action) => ({
    run: action({
      execute: (_input, ctx) => {
        // @ts-expect-error nothing declared, nothing there
        void ctx.services.analytics
      },
    }),
  }),
})

// `bind` gives one plugin its own service in place of the app's.
const receipts = defineService({
  name: 'receipts',
  start: (): FileStore => ({ put: async () => {} }),
})
const media = definePlugin({
  id: 'media',
  requires: { files: service<FileStore>() },
})

defineApp({
  plugins: [billing, media],
  services: { analytics: posthog, files: s3 },
  bind: { billing: { files: receipts } },
})

// Every plugin needing `files` is bound, so the app needs no default for it.
defineApp({
  plugins: [billing],
  services: { analytics: posthog },
  bind: { billing: { files: receipts } },
})

defineApp({
  plugins: [billing, media],
  // @ts-expect-error media still needs the default `files`
  services: { analytics: posthog },
  bind: { billing: { files: receipts } },
})

defineApp({
  plugins: [billing],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error a bound service must fit the plugin's interface too
  bind: { billing: { files: counter } },
})

defineApp({
  plugins: [billing],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error billing does not require `mail`
  bind: { billing: { mail: receipts } },
})

defineApp({
  plugins: [billing],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error no plugin "shipping" is installed
  bind: { shipping: { files: receipts } },
})

// A plugin whose id widened to `string` can't be matched to its binding, so
// any bound key counts rather than demanding a default nobody would use.
function filesPlugin(id: string) {
  return definePlugin({ id, requires: { files: service<FileStore>() } })
}
defineApp({ plugins: [filesPlugin('billing')], bind: { billing: { files: receipts } } })

// A stray entry is refused even beside a valid one. `ServiceBindings` alone is a
// constraint, which TypeScript does not check for excess keys.
defineApp({
  plugins: [billing],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error billing does not require `mail`, even with `files` beside it
  bind: { billing: { files: receipts, mail: receipts } },
})

defineApp({
  plugins: [billing],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error no plugin "shipping", even with billing beside it
  bind: { billing: { files: receipts }, shipping: { files: receipts } },
})

defineApp({
  plugins: [billing, plainPlugin],
  services: { analytics: posthog, files: s3 },
  // @ts-expect-error a plugin that requires nothing has nothing to bind
  bind: { plain: { files: receipts } },
})

// Each exported type, named by a consumer the way one would.
const analyticsNeed: ServiceRequirement<Analytics> = service<Analytics>()
const billingNeeds = { analytics: analyticsNeed } satisfies RequirementRecord
const opened: ServiceValues<typeof billingNeeds> = { analytics: { capture: () => {} } }
const shared: Middleware<PluginFacilities<Record<never, never>, typeof billingNeeds>> = async (
  ctx,
  next,
) => {
  ctx.services.analytics.capture('shared')
  return next()
}
const bound: ServiceBindings<[typeof billing]> = { billing: { files: receipts } }
void opened
void shared
void bound
