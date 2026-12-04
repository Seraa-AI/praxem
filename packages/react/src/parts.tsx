'use client'

import type { App, BuiltinParts, PartDataOf } from '@praxem/core'
import type { MessagePartWire } from '@praxem/protocol'
import type { ComponentType, ReactNode } from 'react'

type PartsOf<A> = A extends App<any> ? A['_types']['parts'] : never

/**
 * Renderers keyed by part name. Plugin parts are namespaced (`todos.progress`),
 * so a typo is a compile error and each renderer's props are inferred from the
 * part's schema (idea doc §36).
 */
export type PartRenderers<A extends App<any>> = {
  [K in keyof PartsOf<A> & string]?: ComponentType<PartDataOf<PartsOf<A>[K]>>
} & {
  [K in keyof BuiltinParts]?: ComponentType<BuiltinParts[K]>
} & {
  /** Fallback for a part this client build does not know how to render. */
  fallback?: ComponentType<{ part: MessagePartWire }>
}

/**
 * Identity function that pins renderers to one app's part union. Nothing to
 * execute — its whole job is to make the object literal check.
 */
export function definePartRenderers<A extends App<any>>(
  renderers: PartRenderers<A>,
): PartRenderers<A> {
  return renderers
}

export interface PartRendererProps<A extends App<any>> {
  part: MessagePartWire
  renderers: PartRenderers<A>
}

/** Renders one part with the matching renderer, or the fallback. */
export function PartRenderer<A extends App<any>>({
  part,
  renderers,
}: PartRendererProps<A>): ReactNode {
  // Dispatching on a runtime part name is the one place a precise mapped type
  // has to be read as a dynamic record. The payload was already validated
  // against this part's schema by the client, so it matches the renderer props.
  const registry = renderers as Record<string, ComponentType<Record<string, unknown>> | undefined>
  const Renderer = registry[part.name]

  if (Renderer) return <Renderer {...(isRecord(part.data) ? part.data : {})} />

  const Fallback = renderers.fallback
  return Fallback ? <Fallback part={part} /> : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
