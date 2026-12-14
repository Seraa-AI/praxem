export { createPraxemHooks } from './create-hooks'
export type { CollectionActionsOf, CollectionItemOf, PraxemHooks } from './create-hooks'

export { PraxemProvider, usePraxemClient } from './provider'
export type { PraxemProviderProps } from './provider'

export {
  useAction,
  useCan,
  useCollection,
  useConnection,
  useRead,
  useResource,
  useResourceState,
  useThread,
} from './hooks'
export type {
  FetchPolicy,
  Selection,
  ThreadStatus,
  UseActionResult,
  UseCollectionOptions,
  UseCollectionResult,
  UseReadOptions,
  UseReadResult,
  UseResourceInput,
  UseResourceResult,
  UseSelectedCollectionResult,
  UseThreadResult,
} from './hooks'

export { shallowEqual } from './select'
export type { Equality } from './select'

export { PartRenderer, definePartRenderers } from './parts'
export { ThreadView } from './thread-view'
export type { ThreadMessageLike, ThreadViewProps } from './thread-view'
export type { PartRendererProps, PartRenderers } from './parts'
