import type { CallToolResult, ScopeChallenge } from '@modelcontextprotocol/server'
import { toWireError, type ToolDescriptor } from '@praxem/core'

import type { McpServerOptions } from './options'
import { blocks, code, codeBlock, entry, heading, list } from './markdown'
import { describeInput } from './schema'

/** What a command may reach: the caller's tools and the app's options, for one request. */
export interface CommandContext {
  options: Pick<McpServerOptions<unknown>, 'learn' | 'toJsonSchema'>
  tools: () => Promise<ToolDescriptor[]>
  toolNamed: (name: string) => Promise<ToolDescriptor | undefined>
  /** Why the caller's token is not enough for this tool, or `undefined` when it is. */
  challenge: (tool: ToolDescriptor) => Promise<ScopeChallenge | undefined>
}

type Parsed<Args> = { args: Args } | { error: string }

interface CommandSpec<Args> {
  name: string
  /** What follows the verb, e.g. `<tool> [json]`. */
  syntax?: string
  summary: string
  parse: (argument: string) => Parsed<Args>
  execute: (args: Args, ctx: CommandContext) => Promise<CallToolResult>
}

/** One `exec` verb. Its arguments' type stays inside `run`, so the table needs no casts. */
interface Command {
  name: string
  usage: string
  run: (argument: string, ctx: CommandContext) => Promise<CallToolResult>
}

function defineCommand<Args>({
  name,
  syntax,
  summary,
  parse,
  execute,
}: CommandSpec<Args>): Command {
  return {
    name,
    usage: entry(code(syntax ? `${name} ${syntax}` : name), summary),
    run: async (argument, ctx) => {
      const parsed = parse(argument)
      return 'error' in parsed ? failure(parsed.error) : execute(parsed.args, ctx)
    },
  }
}

const help = defineCommand({
  name: 'help',
  summary: 'list commands',
  parse: () => ({ args: undefined }),
  execute: async (_args, { options }) =>
    text(
      blocks(
        heading('Commands', 2),
        EXEC_USAGE,
        options.learn && heading('Topics', 2),
        options.learn && topicList(options.learn),
      ),
    ),
})

const learn = defineCommand({
  name: 'learn',
  syntax: '[topic...]',
  summary: 'read how this app works; with no topic, list the topics',
  parse: (argument) => ({ args: words(argument) }),
  execute: async (asked, { options }) =>
    options.learn
      ? text(learnText(options.learn, asked))
      : failure('This app has no topics to learn.'),
})

const search = defineCommand({
  name: 'search',
  syntax: '[words]',
  summary: 'find tools by name or description; with no words, list every tool',
  parse: (query) => ({ args: query }),
  execute: async (query, { tools }) => text(searchText(await tools(), query)),
})

const info = defineCommand({
  name: 'info',
  syntax: '<tool>',
  summary: 'a tool’s description and input schema',
  parse: (argument) => {
    const [name, ...extra] = words(argument)
    return name && extra.length === 0
      ? { args: name }
      : { error: 'info takes exactly one tool name.' }
  },
  execute: async (name, { toolNamed, options }) => {
    const tool = await toolNamed(name)
    return tool ? text(infoText(tool, options)) : noTool(name)
  },
})

interface CallArgs {
  tool: string
  input: unknown
  requestKey?: string
}

const call = defineCommand({
  name: 'call',
  syntax: '[--key <key>] <tool> [json]',
  summary:
    'run a tool with a JSON object as its input; repeat a key to retry without running twice',
  parse: parseCall,
  execute: async ({ tool: name, input, requestKey }, { toolNamed, challenge }) => {
    const tool = await toolNamed(name)
    if (!tool) return noTool(name)
    // Also checked here, for a transport that never asked the scope challenge.
    const needed = await challenge(tool)
    if (needed) {
      return failure(
        `${tool.id} needs the person to approve more access (${needed.scopes.join(' ')}). ` +
          'Ask them to reconnect and approve it, then try again.',
      )
    }
    try {
      const output = await tool.call(input, requestKey ? { requestKey } : {})
      return text(JSON.stringify(output ?? null, null, 2))
    } catch (error) {
      const wire = toWireError(error)
      return failure(`${wire.code}: ${wire.message}`)
    }
  },
})

// A Map, not an object: a verb like `toString` must not find a prototype member.
const commands: Map<string, Command> = new Map(
  [help, learn, search, info, call].map((command) => [command.name, command]),
)

export const EXEC_USAGE: string = list([...commands.values()].map((command) => command.usage))

/** Runs one `exec` command string: picks the verb, parses its arguments, executes. */
export async function runCommand(command: string, ctx: CommandContext): Promise<CallToolResult> {
  const { verb, argument } = splitVerb(command)
  const found = commands.get(verb)
  if (!found) return failure(blocks(`Unknown command "${verb}". Commands:`, EXEC_USAGE))
  return found.run(argument, ctx)
}

/** The tool a command string calls, if it is a well-formed `call`. For the scope challenge. */
export function calledTool(command: string): string | undefined {
  const { verb, argument } = splitVerb(command)
  if (verb !== 'call') return undefined
  const parsed = parseCall(argument)
  return 'error' in parsed ? undefined : parsed.args.tool
}

export function parseCall(argument: string): Parsed<CallArgs> {
  let rest = argument
  let requestKey: string | undefined
  // The key comes before the tool, so nothing inside the JSON can be read as one.
  if (rest.startsWith('--key')) {
    const match = /^--key\s+(\S+)\s*/.exec(rest)
    if (!match?.[1]) return { error: '--key needs a value.' }
    requestKey = match[1]
    rest = rest.slice(match[0].length)
  }

  const [tool = ''] = rest.split(/\s+/, 1)
  if (!tool) return { error: 'call needs a tool name.' }
  const json = rest.slice(tool.length).trim()
  const key = requestKey ? { requestKey } : {}
  // An action without input is called with nothing, not with `{}`.
  if (!json) return { args: { tool, input: undefined, ...key } }
  let input: unknown
  try {
    input = JSON.parse(json)
  } catch {
    return { error: 'The input after the tool name is not valid JSON.' }
  }
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { error: 'call takes a JSON object as its input.' }
  }
  return { args: { tool, input, ...key } }
}

function splitVerb(command: string): { verb: string; argument: string } {
  const trimmed = command.trim()
  const [verb = ''] = trimmed.split(/\s+/, 1)
  return { verb, argument: trimmed.slice(verb.length).trim() }
}

function words(argument: string): string[] {
  return argument.split(/\s+/).filter(Boolean)
}

type Topics = NonNullable<McpServerOptions<unknown>['learn']>

function learnText(topics: Topics, asked: string[]): string {
  const unknown = asked.filter((topic) => !Object.hasOwn(topics, topic))
  if (asked.length === 0 || unknown.length > 0) {
    return blocks(
      unknown.length > 0 && `No topic named ${unknown.join(', ')}.`,
      heading('Topics', 2),
      topicList(topics),
    )
  }
  return blocks(...asked.map((topic) => blocks(heading(topic), topics[topic]?.text)))
}

function topicList(topics: Topics): string {
  return list(Object.entries(topics).map(([name, { summary }]) => entry(name, summary)))
}

/** Tools whose id or description holds every word of the query, id matches first. */
function searchText(tools: ToolDescriptor[], query: string): string {
  const queryWords = words(query.toLowerCase())
  const inId = (tool: ToolDescriptor) =>
    queryWords.some((word) => tool.id.toLowerCase().includes(word))
  const matches = tools
    .filter((tool) =>
      queryWords.every((word) => `${tool.id} ${tool.describe ?? ''}`.toLowerCase().includes(word)),
    )
    .sort((a, b) => Number(inId(b)) - Number(inId(a)))
  if (matches.length === 0) {
    return queryWords.length ? `No tools match "${query}".` : 'No tools are available to you.'
  }
  return list(matches.map((tool) => entry(`${tool.id} (${tool.effect})`, firstLine(tool.describe))))
}

function infoText(tool: ToolDescriptor, options: CommandContext['options']): string {
  const schema = tool.input && describeInput(tool.input, options.toJsonSchema)
  return blocks(
    heading(`${tool.id} (${tool.effect})`),
    tool.describe ?? 'No description.',
    schema
      ? blocks('Input schema:', codeBlock(JSON.stringify(schema, null, 2), 'json'))
      : 'Takes no input: call it with nothing after the name.',
  )
}

function firstLine(describe: string | undefined): string {
  return describe?.trim().split('\n')[0] ?? ''
}

function noTool(name: string): CallToolResult {
  return failure(`No tool named "${name}". Use \`search\` to find one.`)
}

function text(body: string): CallToolResult {
  return { content: [{ type: 'text', text: body }] }
}

function failure(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}
