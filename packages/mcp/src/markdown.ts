/** A block of text, or nothing: `false`, `undefined` and `''` are dropped, so a block can be conditional. */
export type Block = string | false | undefined

/** Blocks separated by a blank line, the empty ones left out. */
export function blocks(...parts: readonly Block[]): string {
  return parts.filter(Boolean).join('\n\n')
}

export function heading(text: string, level = 1): string {
  return `${'#'.repeat(level)} ${text}`
}

/** A bulleted list, one item a line. */
export function list(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join('\n')
}

/** `name — summary`, or just the name when there is nothing to say about it. */
export function entry(name: string, summary?: string): string {
  return summary ? `${name} — ${summary}` : name
}

export function code(text: string): string {
  return `\`${text}\``
}

export function codeBlock(text: string, language = ''): string {
  return `\`\`\`${language}\n${text}\n\`\`\``
}
