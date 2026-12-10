import type { CallToolResult } from '@modelcontextprotocol/server'
import { describe, expect, it } from 'vitest'

import { calledTool, type CommandContext, parseCall, runCommand } from './exec-command'

const noTools: CommandContext = {
  options: {},
  tools: async () => [],
  toolNamed: async () => undefined,
  challenge: async () => undefined,
}

const textOf = (result: CallToolResult) =>
  result.content.map((block) => (block.type === 'text' ? block.text : '')).join('')

describe('parseCall', () => {
  it('keeps spaces inside a call’s JSON input', () => {
    expect(parseCall('notes.search {"query": "share purchase"}')).toEqual({
      args: { tool: 'notes.search', input: { query: 'share purchase' } },
    })
  })

  it('calls a tool with no input with nothing', () => {
    expect(parseCall('notes.list')).toEqual({ args: { tool: 'notes.list', input: undefined } })
  })

  it('reads a request key before the tool, so the JSON cannot supply one', () => {
    expect(parseCall('--key k1 notes.create {"title": "--key x"}')).toEqual({
      args: { tool: 'notes.create', input: { title: '--key x' }, requestKey: 'k1' },
    })
    expect(parseCall('--key')).toHaveProperty('error')
  })

  it('refuses input that is not a JSON object', () => {
    expect(parseCall('notes.list [1]')).toHaveProperty('error')
    expect(parseCall('notes.list {oops')).toHaveProperty('error')
  })
})

describe('calledTool', () => {
  it('names the tool of a well-formed call, and nothing else', () => {
    expect(calledTool('  call --key k notes.create {}')).toBe('notes.create')
    expect(calledTool('info notes.create')).toBeUndefined()
    expect(calledTool('call notes.create {oops')).toBeUndefined()
  })
})

describe('runCommand', () => {
  it('searches on every word after the verb, or lists everything with none', async () => {
    expect(textOf(await runCommand('  search  run   roles ', noTools))).toBe(
      'No tools match "run   roles".',
    )
    expect(textOf(await runCommand('search', noTools))).toBe('No tools are available to you.')
  })

  it('names the commands when the verb is unknown, prototype names included', async () => {
    for (const command of ['delete everything', 'toString']) {
      const result = await runCommand(command, noTools)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('call [--key <key>] <tool>')
    }
  })

  it('teaches only the app’s own topics, not the object’s built-in keys', async () => {
    const ctx: CommandContext = {
      ...noTools,
      options: { learn: { notes: { summary: 'What a note is.', text: 'A note has a title.' } } },
    }
    expect(textOf(await runCommand('learn notes', ctx))).toBe('# notes\n\nA note has a title.')
    expect(textOf(await runCommand('learn toString', ctx))).toContain('No topic named toString.')
  })

  it('refuses info without exactly one tool name', async () => {
    expect((await runCommand('info a b', noTools)).isError).toBe(true)
  })
})
