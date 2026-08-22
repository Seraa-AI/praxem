import type { InferOut, StandardSchemaV1 } from './schema'

/**
 * The only AI surface a plugin sees. Model selection, provider routing, limits,
 * tracing and fallback belong to the host, never to plugin code (brief §5).
 */
export interface InferencePort {
  text(input: TextInput): Promise<TextResult>
  object<S extends StandardSchemaV1>(input: ObjectInput<S>): Promise<InferOut<S>>
  streamText?(input: TextInput): AsyncIterable<TextDelta>
  embed?(input: EmbedInput): Promise<EmbeddingResult>
}

export interface TextInput {
  prompt: string
  system?: string
  /** Host-interpreted hint, never a provider model id. */
  intent?: 'fast' | 'balanced' | 'deep'
  signal?: AbortSignal
}

export interface TextResult {
  text: string
  usage?: TokenUsage
}

export interface ObjectInput<S extends StandardSchemaV1> extends TextInput {
  schema: S
}

export interface TextDelta {
  text: string
}

export interface EmbedInput {
  values: string[]
  signal?: AbortSignal
}

export interface EmbeddingResult {
  embeddings: number[][]
  usage?: TokenUsage
}

export interface TokenUsage {
  inputTokens?: number
  outputTokens?: number
}
