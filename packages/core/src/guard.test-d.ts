import { defineApp, definePlugin } from './plugin'
import type { Guard } from './index'

// An app widens the principal once, and every guard, resolver and job reads the
// widened type. Augmented through the package entry, the way an app would.
declare module './index' {
  interface Principal {
    kind?: 'member' | 'party' | 'support'
    capabilities?: readonly string[]
  }
}

const members: Guard = ({ principal }) => principal.kind === 'member'
const canRefund: Guard = ({ principal }) => principal.capabilities?.includes('refund') ?? false

// @ts-expect-error the widened field keeps its declared values
const typo: Guard = ({ principal }) => principal.kind === 'admin'

// @ts-expect-error a guard answers yes or no, not a string
const wordy: Guard = () => 'no'

defineApp({
  guards: [members],
  plugins: [
    definePlugin({
      id: 'billing',
      actions: (action) => ({ refund: action({ guards: [canRefund], execute: () => true }) }),
    }),
  ],
})

void typo
void wordy
