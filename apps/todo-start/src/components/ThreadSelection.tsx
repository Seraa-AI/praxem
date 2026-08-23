import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'

/**
 * One shared thread for the workspace, rather than one per user or per visit.
 *
 * A fixed id means two windows are watching the same conversation — the same
 * property the todo list already has, applied to the assistant.
 */
export const WORKSPACE_THREAD = 'thread_workspace'

export interface SelectedThread {
  id: string
  /** What the panel calls it. */
  label: string
}

interface ThreadSelectionValue {
  selected: SelectedThread
  select: (thread: SelectedThread) => void
  /** Back to the assistant. */
  clear: () => void
}

const ThreadSelectionContext = createContext<ThreadSelectionValue | undefined>(undefined)

const WORKSPACE: SelectedThread = { id: WORKSPACE_THREAD, label: 'Assistant' }

/**
 * Which thread the panel is showing.
 *
 * The panel is one surface over many threads: the assistant's conversation and
 * every todo's run are the same kind of thing, so viewing a run should not need
 * a second component that renders parts slightly differently.
 */
export function ThreadSelectionProvider({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<SelectedThread>(WORKSPACE)

  const value = useMemo(
    () => ({
      selected,
      select: setSelected,
      clear: () => setSelected(WORKSPACE),
    }),
    [selected],
  )

  return <ThreadSelectionContext.Provider value={value}>{children}</ThreadSelectionContext.Provider>
}

export function useThreadSelection(): ThreadSelectionValue {
  const value = useContext(ThreadSelectionContext)
  if (!value) throw new Error('useThreadSelection must be used inside ThreadSelectionProvider')
  return value
}
