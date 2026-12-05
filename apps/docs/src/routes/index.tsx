import { createFileRoute, Link } from '@tanstack/react-router'
import { Check, Copy } from 'lucide-react'
import { useState } from 'react'
import { Wordmark } from '@/components/wordmark'

export const Route = createFileRoute('/')({
  component: HomePage,
})

const INSTALL_COMMAND = 'pnpm add @praxem/core @praxem/client'

const PRIMITIVES = [
  {
    name: 'Action',
    text: 'A self-contained unit of domain work. The same one runs from a button, a job or a model.',
  },
  {
    name: 'Resource',
    text: 'What exists, with stable identity and a version. The client caches by both.',
  },
  {
    name: 'Thread',
    text: 'The durable interaction around work: an event log you can replay from a cursor.',
  },
  {
    name: 'Part',
    text: 'Typed content inside a message, validated on the way in and again before it renders.',
  },
]

const GITHUB_URL = 'https://github.com/Seraa-AI/praxem'

function HomePage() {
  return (
    <div className="flex min-h-screen flex-col bg-fd-background text-fd-foreground">
      <header className="border-b border-fd-border">
        <div className="mx-auto flex max-w-5xl items-center gap-3 px-4 py-4 sm:px-8">
          <Wordmark className="text-base" />
          <span className="rounded-sm border border-fd-border px-1.5 py-px font-mono text-[0.6875rem] text-fd-muted-foreground">
            Pre-1.0
          </span>
          <nav className="ml-auto flex items-center gap-5 text-sm text-fd-muted-foreground">
            <Link to="/docs/$" className="transition-colors hover:text-fd-foreground">
              Docs
            </Link>
            <a
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-fd-foreground"
            >
              GitHub
            </a>
          </nav>
        </div>
      </header>

      <main className="flex-1">
        <section className="mx-auto max-w-5xl px-4 pt-16 pb-16 sm:px-8 sm:pt-28 sm:pb-24">
          <h1 className="max-w-[22ch] text-[2.25rem] leading-[1.08] font-semibold tracking-[-0.03em] text-balance sm:text-[3.5rem] lg:text-[4rem]">
            <span className="block text-fd-muted-foreground">AI SDKs solve inference.</span>
            <span className="block">Praxem solves the application around it.</span>
          </h1>
          <p className="mt-6 max-w-[58ch] text-lg leading-relaxed text-fd-muted-foreground sm:mt-8">
            Actions, resources, threads, typed parts and realtime projection, with a typed client
            inferred from your app. Bring your own model stack.
          </p>

          <div className="mt-10 flex flex-col gap-3 sm:flex-row sm:items-stretch">
            <InstallCommand />
            <Link
              to="/docs/$"
              params={{ _splat: 'getting-started' }}
              className="inline-flex items-center justify-center rounded-md bg-praxem-ink px-5 py-3 text-sm font-semibold text-praxem-ink-foreground transition-opacity hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Read the docs
            </Link>
          </div>
        </section>

        <section
          aria-labelledby="primitives"
          className="mx-auto max-w-5xl px-4 pb-20 sm:px-8 sm:pb-28"
        >
          <h2
            id="primitives"
            className="border-b border-fd-border pb-3 text-sm font-semibold text-fd-muted-foreground"
          >
            The four primitives
          </h2>
          <dl>
            {PRIMITIVES.map((primitive) => (
              <div
                key={primitive.name}
                className="grid gap-1 border-b border-fd-border py-5 sm:grid-cols-[12rem_1fr] sm:gap-8"
              >
                <dt className="font-mono text-[0.9375rem] font-medium">{primitive.name}</dt>
                <dd className="max-w-[60ch] leading-relaxed text-fd-muted-foreground">
                  {primitive.text}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      </main>

      <footer className="border-t border-fd-border">
        <div className="mx-auto flex max-w-5xl flex-wrap gap-x-6 gap-y-1 px-4 py-6 text-xs text-fd-muted-foreground sm:px-8">
          <span>Built by Seraa AI</span>
          <span>Apache-2.0</span>
        </div>
      </footer>
    </div>
  )
}

function InstallCommand() {
  const [copied, setCopied] = useState(false)

  function copy() {
    void navigator.clipboard.writeText(INSTALL_COMMAND).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    })
  }

  return (
    <div className="flex min-w-0 items-center rounded-md border border-fd-border bg-fd-card font-mono text-[0.8125rem] sm:text-sm">
      <code className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-3 ps-3.5 pe-2 whitespace-nowrap sm:gap-2 sm:ps-4">
        <span className="text-fd-muted-foreground select-none">$</span>
        <span>{INSTALL_COMMAND}</span>
        <span
          aria-hidden="true"
          className="praxem-caret inline-block h-[1.1em] w-[0.55em] shrink-0 bg-fd-primary"
        />
      </code>
      <button
        type="button"
        onClick={copy}
        aria-label={copied ? 'Copied' : 'Copy install command'}
        className="me-1.5 grid size-8 shrink-0 place-items-center rounded-sm text-fd-muted-foreground transition-colors hover:bg-fd-accent hover:text-fd-foreground"
      >
        {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
      </button>
    </div>
  )
}
