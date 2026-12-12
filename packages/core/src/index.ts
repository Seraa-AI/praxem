// Type model (brief §2)
export { actionRef, actionsWith, createActionFactory, defineAction } from './action'
export type {
  Action,
  ActionContract,
  ActionDefinition,
  ActionEffect,
  ActionExposure,
  DependsOnDeclaration,
  ReturnsDeclaration,
  ActionFactory,
  ActionInputOf,
  ActionOutputOf,
  ActionRecord,
  ActionRef,
  BoundActionDefinition,
  BoundContractImplementation,
  ClientActions,
  ContractImplementation,
  ContractResult,
  NoInput,
  RefInputOf,
  RefOutputOf,
} from './action'

export { defineResource, refKey, refOf } from './resource'
export type {
  Resource,
  ResourceDefinition,
  ResourceEntity,
  ResourceFactory,
  ResourceListInput,
  ResourceListResult,
  ResourceRef,
  SessionMatch,
  VersionSource,
} from './resource'

export { definePart } from './part'
export type {
  BuiltinParts,
  Part,
  PartCategory,
  PartDataOf,
  PartDefinition,
  PartInputOf,
  PartRecord,
  PartWrite,
} from './part'

export { defineTopic, defaultTopicScheme, topicCallers } from './topics'
export type {
  TopicBuilder,
  TopicCallers,
  TopicDefinition,
  TopicRecord,
  TopicScheme,
  CollectionRef,
} from './topics'

export { defineEvent, subscribe } from './events'
export type {
  EmitOptions,
  EventBuilder,
  EventFacility,
  EventInputOf,
  EventRecord,
  EventSubscription,
  SubscribeOptions,
} from './events'

export { defineApp, definePlugin } from './plugin'
export type {
  AnyPlugin,
  App,
  AppActions,
  AppDefinition,
  AppParts,
  AppResources,
  AppThreads,
  AppTopics,
  ClientActionsOf,
  PluginShape,
  Plugin,
  PluginDefinition,
  PluginActions,
  PluginFacilities,
  ServiceBindings,
  PluginResources,
  ResourceRecord,
  StoreFactory,
} from './plugin'

export {
  ExtensionError,
  definePluginExtension,
  projectExtensions,
  serverBinding,
  validateExtensions,
} from './extension'
export type {
  AnyExtension,
  Extension,
  ExtensionAttachment,
  ExtensionDefinition,
  ExtensionHost,
  ExtensionProjection,
  ExtensionTarget,
  ExtensionTargetOf,
  JsonValue,
  ProjectExtensionsOptions,
  ServerAttachment,
  ServerBinding,
  ServicesSource,
} from './extension'

export { defineService, service } from './service'
export type {
  AnyService,
  RequirementRecord,
  Service,
  ServiceDefinition,
  ServiceKind,
  ServiceRecord,
  ServiceRequirement,
  ServiceValues,
} from './service'

// Middleware (auth and every other check that wraps an invocation)
export { chainMiddleware, scope, unless, when } from './middleware'
export type {
  InvocationMeta,
  Middleware,
  MiddlewareContext,
  ScopeOptions,
  ScopedMiddleware,
} from './middleware'

// Guards (whether a caller may reach an action at all, before any of it runs)
export type { Guard, GuardContext, Surface } from './guard'

// Context composition (brief §4). Inference is NOT here — it is injected by the
// app through `createContextProvider`, so core never depends on a model stack.
export { baseContext, composeActionContext, createContextProvider, threadContext } from './context'
export type {
  ActionContext,
  ComposedFacilities,
  BaseContext,
  ContextProvider,
  ExecutionMeta,
  Invoke,
  InvokeFromActionOptions,
  Principal,
  PrincipalResolver,
  ProvidedBy,
  RuntimeEnv,
  TraceMeta,
} from './context'

// Stores and change tracking (brief §9)
export { BOUND, ChangeSet, boundStoreOf, resourceStore, trackStores } from './store'
export type {
  BoundMarker,
  BoundResourceStore,
  BoundStore,
  Change,
  CollectionEntry,
  OwnWrites,
  ResourceStore,
  ResourceStoreOptions,
  ServedStore,
  StoreRecord,
  StoreRegistry,
  StoreWrite,
  WriteResult,
  WritingStore,
} from './store'

// Threads (brief §6)
export { nullThreadWriter } from './thread'
export type {
  ResumeFacts,
  Thread,
  ThreadMessage,
  ThreadStore,
  TurnLease,
  TurnLeaseOptions,
  ThreadWrite,
  ThreadWriter,
  TranscriptMessage,
} from './thread'
export { textStream } from './stream'
export type { TextChunk, TextStreamOptions } from './stream'
export { defineThread } from './thread-definition'
export type {
  MessageAction,
  ThreadAccessContext,
  ThreadAccessPolicy,
  ThreadDefinition,
  ThreadDefinitionInput,
  ThreadFactory,
  ThreadMessageInput,
  ThreadRecord,
} from './thread-definition'
export { ThreadRuntime, createThreadRuntime } from './thread-runtime'
export type { ThreadRuntimeOptions } from './thread-runtime'

// Durability (invocation lifecycle: commit, then deliver)
export { createMemoryOutbox, createProjectionWorker } from './outbox'
export type {
  CancelRecord,
  JobRecord,
  Outbox,
  OutboxRecord,
  ProjectionRecord,
  ProjectionWorker,
  ProjectionWorkerOptions,
} from './outbox'
export {
  createMemoryTransactionalOutbox,
  isCancelRecord,
  isJob,
  isJobRecord,
  parseOutboxRecord,
} from './outbox'
export { createMemoryIdempotencyStore } from './idempotency'
export type { IdempotencyOutcome, IdempotencyStore, MemoryIdempotencyOptions } from './idempotency'

// Distribution (brief §8, §14)
export {
  createMemoryBackplane,
  createMemoryThreadStore,
  isClientBound,
  isControlMessage,
} from './backplane'
export type { Backplane, BackplaneMessage, ControlMessage, Subscription } from './backplane'

// Runtime and hosts (brief §11, §12, §15)
export {
  DEFAULT_INVOCATION_LEASE_MS,
  DEFAULT_MAX_INVOKE_DEPTH,
  Runtime,
  RuntimeError,
  createRuntime,
  errors,
  isTerminal,
  retryAfterOf,
  toWireError,
} from './runtime'
export type {
  ActionManifestEntry,
  ReadDependency,
  CanOptions,
  InvokeOptions,
  ScheduledOptions,
  InvokeResult,
  ResourceEnvelope,
  RuntimeOptions,
} from './runtime'

export { createPraxem, memoryStorage } from './praxem'
export type { LifecycleContext, LifecycleHooks } from './lifecycle'
export type {
  ConsumerOptions,
  MountOptions,
  Praxem,
  PraxemOptions,
  ProcessRole,
  RunOptions,
  ShutdownSignal,
  Storage,
  StorageLifecycleContext,
} from './praxem'

export {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_IN_FLIGHT,
  createHttpHandler,
  createRouteHandlers,
  errorResponse,
} from './http'
export { originAllowed } from './origin'
export type { AllowedOrigins, OriginHeaders } from './origin'
export type { HttpHandlerOptions, RouteHandlers, RouteInput, WireChange } from './http'

export { createMemoryTransactionRunner, noTransactions } from './transaction'
export { DEFAULT_MAX_QUEUED_TRANSACTIONS, serialTransactions } from './serial-transactions'
export type { SerialTransactionsOptions } from './serial-transactions'
export type { TransactionHandle, TransactionRunner } from './transaction'

export { defineRunner, inlineRunner, runJobOptions } from './jobs'
export type {
  BuiltinEnqueueOptions,
  Delivery,
  EnqueueOptions,
  Job,
  JobConsumer,
  JobOptions,
  RunnerName,
  RunnerOptions,
  RunnerOptionsOf,
  Runner,
  RunnerDefinition,
  RunJob,
  ScheduledState,
  Schedule,
  Unschedule,
  UnscheduleOptions,
} from './jobs'

export { actionIdOf, toolNameOf } from './tools'
export type { ToolDescriptor, ToolsOptions } from './tools'

export { selectResume } from './resume'
export type { ResumeMode, ResumeRequest, ResumeResolution } from './resume'

export {
  DEFAULT_MAX_FRAMES_IN_FLIGHT,
  DEFAULT_MAX_HELD_FRAMES,
  Session,
  createSession,
} from './session'
export type { SessionOptions } from './session'

export { consoleSink, createLogger, silentSink } from './logger'
export type {
  ConsoleSinkOptions,
  LogFields,
  LogFieldsWithError,
  Logger,
  LogLevel,
  LogRecord,
  LogSink,
} from './logger'

export { definedEntries, spreadIf, suppliedEntries } from './optional'
export { createCaller } from './caller'
export type {
  Caller,
  CallerOptions,
  CallOptions,
  ServerActionCaller,
  ServerActionCallers,
} from './caller'
export { announcements } from './announce'
export type { AnnounceOptions, ExternalChange } from './announce'

// Validation
export { ValidationError, validate } from './schema'
export type { InferIn, InferOut, StandardSchemaV1 } from './schema'
