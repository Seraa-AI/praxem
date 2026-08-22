'use client'

import type { App, BuiltinParts } from '@noda/core'
import type { MessagePartWire } from '@noda/protocol'
import type { ReactNode } from 'react'

type PartsOf<A> = A extends App<any> ? A['_types']['parts'] : never

/**
 * Renderers for every part an app can produce. Plugin parts are typed from the
 * app; builtin parts (text, action, error) are always available.
 */
export type PartRenderers<A extends App<any>> = {
  [K in keyof PartsOf<A> & string]?: (data: PartsOf<A>[K]['_data'], part: MessagePartWire) => ReactNode
} & {
  [K in keyof BuiltinParts]?: (data: BuiltinParts[K], part: MessagePartWire) => ReactNode
} & {
  /** Fallback for a part this client build does not know how to render yet. */
  unknown?: (part: MessagePartWire) => ReactNode
}

export interface PartRendererProps {
  part: MessagePartWire
}

/**
 * Build a renderer bound to one app's part union:
 * `const Part = createPartRenderer<typeof app>({ progress: (d) => <Bar value={d.progress} /> })`
 */
export function createPartRenderer<A extends App<any>>(renderers: PartRenderers<A>) {
  return function PartRenderer({ part }: PartRendererProps): ReactNode {
    const render = (renderers as Record<string, ((data: unknown, part: MessagePartWire) => ReactNode) | undefined>)[
      part.name
    ]
    if (render) return render(part.data, part)
    return renderers.unknown?.(part) ?? null
  }
}
