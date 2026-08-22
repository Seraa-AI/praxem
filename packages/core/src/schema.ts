import type { StandardSchemaV1 } from '@standard-schema/spec'

export type { StandardSchemaV1 }

/** Input type accepted by a schema (what a caller passes in). */
export type InferIn<S> = S extends StandardSchemaV1 ? StandardSchemaV1.InferInput<S> : unknown

/** Output type produced by a schema (what a handler receives). */
export type InferOut<S> = S extends StandardSchemaV1 ? StandardSchemaV1.InferOutput<S> : unknown

/**
 * Validate a value against any Standard Schema validator (zod, valibot, arktype, ...).
 * Returns the parsed value or throws a `ValidationError`.
 */
export async function validate<S extends StandardSchemaV1>(
  schema: S,
  value: unknown,
): Promise<StandardSchemaV1.InferOutput<S>> {
  const result = await schema['~standard'].validate(value)
  if (result.issues) throw new ValidationError([...result.issues])
  return result.value
}

export class ValidationError extends Error {
  readonly issues: readonly StandardSchemaV1.Issue[]

  constructor(issues: readonly StandardSchemaV1.Issue[]) {
    super(issues.map(formatIssue).join('; ') || 'Validation failed')
    this.name = 'ValidationError'
    this.issues = issues
  }
}

function formatIssue(issue: StandardSchemaV1.Issue): string {
  const path = issue.path
    ?.map((segment) => (typeof segment === 'object' ? segment.key : segment))
    .join('.')
  return path ? `${path}: ${issue.message}` : issue.message
}
