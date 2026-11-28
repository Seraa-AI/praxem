import { appName } from '@/lib/shared'

/**
 * The name followed by a block caret in the accent colour: the cursor a thread
 * replays from. Used in the docs nav and on the landing page.
 */
export function Wordmark({ className = '' }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-baseline gap-[0.12em] font-semibold tracking-[-0.02em] ${className}`}
    >
      {appName}
      <span
        aria-hidden="true"
        className="inline-block h-[0.95em] w-[0.42em] translate-y-[0.12em] bg-fd-primary"
      />
    </span>
  )
}
