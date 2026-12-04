import { useConnection } from '../praxem/hooks'

/**
 * Shows whether this window is actually live. Worth having in the demo: the
 * whole two-window story is meaningless if you can't tell that both sockets
 * are open.
 */
export function ConnectionBadge() {
  const status = useConnection()

  const label =
    status === 'open'
      ? 'live'
      : status === 'connecting'
        ? 'connecting…'
        : status === 'closed'
          ? 'reconnecting…'
          : 'offline'

  return (
    <span className={`connection connection-${status}`}>
      <span className="connection-dot" />
      {label}
    </span>
  )
}
