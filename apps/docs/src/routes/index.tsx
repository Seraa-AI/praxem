import { createFileRoute, Link } from '@tanstack/react-router'

export const Route = createFileRoute('/')({
  component: HomePage,
})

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

function HomePage() {
  return (
    <div className="flex flex-col min-h-screen bg-fd-background text-fd-foreground">
      <header className="flex items-center gap-6 px-8 py-4 border-b border-fd-border">
        <span className="font-mono text-sm font-semibold tracking-tight">Noda</span>
        <nav className="flex items-center gap-5 ml-auto text-sm text-fd-muted-foreground">
          <Link to="/docs/$" className="hover:text-fd-foreground transition-colors">
            Docs
          </Link>
          <a
            href="https://github.com/Seraa-AI/noda"
            target="_blank"
            rel="noreferrer"
            className="hover:text-fd-foreground transition-colors"
          >
            GitHub
          </a>
        </nav>
      </header>

      <main className="flex flex-col items-center justify-center flex-1 text-center px-6 py-24 gap-8">
        <div className="flex flex-col items-center gap-4 max-w-2xl">
          <span className="text-xs font-mono font-semibold tracking-widest uppercase text-fd-muted-foreground border border-fd-border rounded-full px-3 py-1">
            Pre-1.0
          </span>
          <h1 className="text-5xl font-bold tracking-tight leading-tight">
            AI SDKs solve inference.
            <br />
            Noda solves the application around it.
          </h1>
          <p className="text-lg text-fd-muted-foreground leading-relaxed max-w-lg">
            Actions, resources, threads, typed parts and realtime projection, with a typed client
            inferred from your app. Bring your own model stack.
          </p>
        </div>

        <div className="flex items-center gap-2 bg-fd-card border border-fd-border rounded-lg px-5 py-3 font-mono text-sm">
          <span className="text-fd-muted-foreground select-none">$</span>
          <span>pnpm add @noda/core @noda/client</span>
        </div>

        <Link
          to="/docs/$"
          params={{ _splat: 'getting-started' }}
          className="inline-flex items-center gap-2 bg-fd-primary text-fd-primary-foreground rounded-lg px-5 py-2.5 text-sm font-semibold hover:opacity-90 transition-opacity"
        >
          Read the docs →
        </Link>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4 max-w-2xl w-full text-left">
          {PRIMITIVES.map((primitive) => (
            <div
              key={primitive.name}
              className="bg-fd-card border border-fd-border rounded-xl p-5 flex flex-col gap-2"
            >
              <span className="font-mono font-semibold text-sm">{primitive.name}</span>
              <span className="text-xs text-fd-muted-foreground leading-relaxed">
                {primitive.text}
              </span>
            </div>
          ))}
        </div>
      </main>

      <footer className="text-center text-xs text-fd-muted-foreground py-6 border-t border-fd-border">
        Built by Seraa AI · Apache-2.0
      </footer>
    </div>
  )
}
