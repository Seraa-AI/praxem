/**
 * Spread a property only when it has a value.
 *
 * ```ts
 * { running: status.running, ...spreadIf('activeMessageId', status.activeMessageId) }
 * ```
 *
 * The conditional spread it replaces appears about seventy times in this
 * repository, always in the same shape:
 *
 * ```ts
 * ...(value !== undefined ? { key: value } : {})
 * ```
 *
 * That shape exists because of `exactOptionalPropertyTypes`, which is worth
 * keeping: `{ key: undefined }` and `{}` are genuinely different — one says the
 * property is absent, the other says it is present and empty. A store that
 * writes the first when it meant the second persists a null nobody asked for.
 *
 * So the rule stays and the ceremony goes. Reading `spreadIf` at a call site
 * says "optional, omitted when absent" in a way the ternary makes you decode.
 */
export function spreadIf<K extends string, V>(
  key: K,
  value: V | undefined | null,
): { [P in K]?: V } {
  // `null` counts as absent as well: it arrives from JSON and from stores that
  // have no way to express "missing", and spreading it would put a null where
  // the type promises an absent key.
  return (value === undefined || value === null ? {} : { [key]: value }) as { [P in K]?: V }
}

/**
 * The same, for a whole object: keeps the entries that have values.
 *
 * For the case where several optional properties are being assembled at once
 * and a chain of `spreadIf` calls would be longer than the object it builds.
 */
export function definedEntries<T extends object>(
  source: T,
): { [K in keyof T]?: NonNullable<T[K]> } {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value !== null) out[key] = value
  }
  return out as { [K in keyof T]?: NonNullable<T[K]> }
}

/**
 * Keeps the entries that were actually supplied, and treats `null` as one.
 *
 * The distinction from `definedEntries` is the whole reason both exist, and it
 * is not a stylistic one. `definedEntries` drops `null` because a null usually
 * arrived from JSON or from a store with no way to say "missing". Here a null
 * is an answer: an ORM reads a present `null` as "set this column to NULL" and
 * an absent key as "do not touch this column", so dropping it would turn
 * "clear the parent" into "leave the parent alone" — a patch that silently does
 * nothing, which is the worst shape a write bug takes.
 *
 * Reach for this when building a partial update. Reach for `definedEntries`
 * when assembling a value where absent and null mean the same thing.
 */
export function suppliedEntries<T extends object>(
  source: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined) out[key] = value
  }
  return out as { [K in keyof T]?: Exclude<T[K], undefined> }
}
