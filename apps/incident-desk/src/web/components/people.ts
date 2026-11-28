import { people } from '../../server/directory'

/** The demo directory is public, so the interface can show names instead of ids. */
export function personName(userId: string): string {
  return people.find((person) => person.userId === userId)?.name ?? userId
}
