export { Client, createClient } from './client'
export type {
  ActionCaller,
  ActionCallers,
  FlatActionCallers,
  NestedActionCallers,
  ClientOptions,
  CollectionHandle,
  CollectionSource,
  ResourceHandle,
  ThreadHandle,
} from './client'

export { NormalizedCache, entityKey } from './cache'
export type { CollectionState, EntityKey, EntityRecord, Projection } from './cache'

export { ActionCallError, TopicManager, httpTransport, websocketTransport } from './transport'
export type {
  ActionResponse,
  HttpTransport,
  HttpTransportOptions,
  RealtimeStatus,
  RealtimeTransport,
  WebSocketTransportOptions,
} from './transport'

export { addPendingMessage, applyThreadEvent, emptyThreadState } from './thread-state'
export type { ThreadMessageState, ThreadState } from './thread-state'
