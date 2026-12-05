/**
 * The outside system remediation acts on: a deploy tool, a feature-flag
 * service, a cloud API. Faked, but with the one property a real one must have
 * for retries to be safe: it deduplicates by a key the caller supplies.
 *
 * Praxem cannot make a side effect happen exactly once. What it can do is hand
 * the action a key that stays the same across every retry of one intent
 * (`ctx.execution.idempotencyKey`), and a provider that honours keys turns a
 * repeated call into a repeated answer.
 */
export interface RemediationProvider {
  apply(request: { key: string; step: string }): Promise<{ receipt: string }>
  /** Every step the provider actually carried out, in order. */
  readonly applied: readonly string[]
  /** Every request it received, including the ones it answered from a receipt. */
  readonly calls: number
  /** Make the call for this step fail once, after the provider has already acted. */
  failAfterApplying(step: string): void
}

export function createRemediationProvider(options: { delayMs?: number } = {}): RemediationProvider {
  const receipts = new Map<string, string>()
  const applied: string[] = []
  const lostResponses = new Set<string>()
  let calls = 0

  return {
    applied,
    get calls() {
      return calls
    },
    failAfterApplying: (step) => void lostResponses.add(step),
    async apply({ key, step }) {
      calls++
      await new Promise((resolve) => setTimeout(resolve, options.delayMs ?? 0))
      const seen = receipts.get(key)
      if (seen) return { receipt: seen }

      const receipt = `rcpt_${receipts.size + 1}`
      receipts.set(key, receipt)
      applied.push(step)

      // The worst case for a caller: the change happened, the answer did not
      // arrive. Only a key lets the retry find out instead of doing it again.
      if (lostResponses.delete(step)) throw new Error(`Lost the response for "${step}"`)
      return { receipt }
    },
  }
}
