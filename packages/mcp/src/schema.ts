import type { StandardSchemaV1 } from '@praxem/core'

/** Turns an action's schema into JSON Schema, when the app's schema library can't say it itself. */
export type ToJsonSchema = (schema: StandardSchemaV1) => object | undefined

/**
 * A schema's input as JSON Schema, which is what a model reads before it calls.
 *
 * Asked of the schema itself, through the library-neutral Standard JSON Schema
 * interface, so Praxem never depends on the library an app chose. An app whose
 * library can't answer passes `toJsonSchema`.
 */
export function describeInput(
  schema: StandardSchemaV1,
  toJsonSchema: ToJsonSchema | undefined,
): object | undefined {
  const own = toJsonSchema?.(schema)
  if (own) return own
  // The Standard JSON Schema face a schema may carry beside Standard Schema (zod ≥ 4.2 does).
  const props: object = schema['~standard']
  if (!('jsonSchema' in props) || typeof props.jsonSchema !== 'object' || !props.jsonSchema) {
    return undefined
  }
  const { jsonSchema } = props
  if (!('input' in jsonSchema) || typeof jsonSchema.input !== 'function') return undefined
  try {
    const json: unknown = jsonSchema.input({ target: 'draft-2020-12' })
    return typeof json === 'object' && json !== null ? json : undefined
  } catch {
    return undefined
  }
}
