import type { ProcessRole } from '@praxem/core'

/**
 * What this deployment's web process is, decided once.
 *
 * A dev server has two entry points touching one runtime — the Vite plugin that
 * takes over the HTTP upgrade, and TanStack's server entry that mounts the
 * handler — and the runtime refuses to be opened twice under different roles.
 * They read this rather than each deciding, because the failure when they
 * disagree is a 500 on the first request with a lifecycle error behind it, and
 * nothing about that says "two files chose differently".
 *
 * An environment variable selects which role an entry point runs in, which is
 * allowed. What it must never do is change what importing the application
 * means — and it does not: `app.ts` is identical either way, and no plugin can
 * tell which process executes it.
 */
export const webRole: Extract<ProcessRole, 'combined' | 'server'> =
  process.env.PRAXEM_SPLIT === '1' ? 'server' : 'combined'
