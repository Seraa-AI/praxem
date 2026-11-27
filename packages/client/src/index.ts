export { Client, createClient } from './client'
export type {
  ActionCaller,
  ActionCallers,
  FlatActionCallers,
  NestedActionCallers,
  ClientOptions,
  CollectionHandle,
  CollectionPage,
  CollectionSource,
  ResourceHandle,
  ThreadHandle,
} from './client'

export { NormalizedCache, entityKey } from './cache'
export type { CollectionState, CollectionWrite, EntityKey, EntityRecord, Projection } from './cache'

export { ActionCallError, TopicManager, httpTransport, websocketTransport } from './transport'
export type {
  ActionResponse,
  HttpTransport,
  HttpTransportOptions,
  RealtimeStatus,
  RealtimeTransport,
  WebSocketConstructor,
  WebSocketLike,
  WebSocketTransportOptions,
} from './transport'

export { addPendingMessage, applyThreadEvent, emptyThreadState } from './thread-state'
export type { ThreadMessageState, ThreadState } from './thread-state'
