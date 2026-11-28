import { useEffect, useState } from 'react'
import { z } from 'zod'
import { ViewerSchema, type Viewer } from '../domain/schema'
import { SESSION_COOKIE } from '../server/directory'

/**
 * Who is signed in, and what they may call. Neither is a Noda primitive, and
 * neither needs to be: the server already answers both, through an action and
 * through the guard-filtered manifest. These hooks only ask, once per page.
 */

const viewer: Promise<Viewer | null> = fetch('/api/actions/incidents.whoami', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: 'null',
})
  .then(async (response) =>
    response.ok ? z.object({ data: ViewerSchema }).parse(await response.json()).data : null,
  )
  .catch(() => null)

const Manifest = z.object({ actions: z.array(z.object({ id: z.string() })) })
const callable: Promise<ReadonlySet<string>> = fetch('/api/actions')
  .then(async (response) => Manifest.parse(await response.json()))
  .then(({ actions }) => new Set(actions.map((action) => action.id)))
  .catch(() => new Set())

function usePromise<T>(promise: Promise<T>): T | undefined {
  const [value, setValue] = useState<T | undefined>(undefined)
  useEffect(() => {
    let live = true
    void promise.then((resolved) => live && setValue(resolved))
    return () => {
      live = false
    }
  }, [promise])
  return value
}

/** `undefined` while asking, `null` when nobody is signed in. */
export const useViewer = () => usePromise(viewer)

/**
 * Whether this person may call an action at all — the guards' answer, which
 * is what decides whether to show the control. It can go stale; the server
 * decides again on every call, so a stale yes costs a refused click, never a
 * decision that should not have happened.
 */
export function useCapability(actionId: string): boolean | undefined {
  return usePromise(callable)?.has(actionId)
}

export function signInAs(userId: string): void {
  document.cookie = `${SESSION_COOKIE}=${encodeURIComponent(userId)}; path=/; samesite=lax`
  location.reload()
}
