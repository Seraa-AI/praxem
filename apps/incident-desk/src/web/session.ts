import { useEffect, useState } from 'react'
import type { Viewer } from '../domain/schema'
import { SESSION_COOKIE } from '../server/directory'
import { client } from './client'

/**
 * Who is signed in. The host decides that and the server already answers it,
 * through the `incidents.whoami` action, so the page asks the same way it
 * calls any action: through the client, typed by the app. Asked once per
 * page, because switching person reloads it.
 */
const viewer: Promise<Viewer | null> = client.actions.incidents.whoami(undefined).catch(() => null)

/** `undefined` while asking, `null` when nobody is signed in. */
export function useViewer(): Viewer | null | undefined {
  const [value, setValue] = useState<Viewer | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    void viewer.then((resolved) => live && setValue(resolved))
    return () => {
      live = false
    }
  }, [])
  return value
}

export function signInAs(userId: string): void {
  document.cookie = `${SESSION_COOKIE}=${encodeURIComponent(userId)}; path=/; samesite=lax`
  location.reload()
}
