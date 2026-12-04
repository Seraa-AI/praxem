import type { Guard, Principal } from '@praxem/core'
import type { Viewer } from '../domain/schema'

/**
 * Who exists, and what they may do. The host's, not Praxem's: a real deployment
 * reads this from its identity provider and its own membership tables.
 *
 * Two organizations, so tenant isolation has something to isolate, and two
 * approvers in the first, so two people can race to decide the same thing.
 */
export const people: readonly Viewer[] = [
  { orgId: 'acme', userId: 'ana', name: 'Ana Okafor', role: 'approver' },
  { orgId: 'acme', userId: 'cleo', name: 'Cleo Ito', role: 'approver' },
  { orgId: 'acme', userId: 'ben', name: 'Ben Mutua', role: 'operator' },
  { orgId: 'globex', userId: 'dev', name: 'Dev Rao', role: 'approver' },
]

export const SESSION_COOKIE = 'desk_user'

/**
 * The demo's sign-in: a cookie naming a person in the directory.
 *
 * Not authentication — anyone can set a cookie — which is why it lives here,
 * in the one place a real app would put its session lookup. Everything
 * downstream receives a principal and never sees where it came from. A cookie
 * rather than a header because the WebSocket upgrade carries cookies too, so
 * HTTP and the socket resolve the same person.
 */
export function principalFor(request: Request): Principal {
  const userId = cookie(request.headers.get('cookie') ?? '', SESSION_COOKIE)
  const person = people.find((candidate) => candidate.userId === userId)
  return person ? { orgId: person.orgId, userId: person.userId } : { orgId: 'nobody' }
}

/** The directory entry behind a principal, if it names a real person. */
export function viewerOf(principal: Principal): Viewer | undefined {
  return people.find(
    (person) => person.userId === principal.userId && person.orgId === principal.orgId,
  )
}

export const signedIn: Guard = ({ principal }) => viewerOf(principal) !== undefined

/** A person, through the interface. A tool call is never this. */
export const human: Guard = ({ invocation }) => invocation.surface === 'ui'

export const approver: Guard = ({ principal }) => viewerOf(principal)?.role === 'approver'

function cookie(header: string, name: string): string | undefined {
  for (const pair of header.split(';')) {
    const [key, ...value] = pair.trim().split('=')
    if (key === name) return decodeURIComponent(value.join('='))
  }
  return undefined
}
