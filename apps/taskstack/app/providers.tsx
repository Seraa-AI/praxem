'use client'

import { httpTransport } from '@ai-runtime/core'
import { AIRuntimeProvider } from '@ai-runtime/react'
import { useMemo, type ReactNode } from 'react'

export function Providers({ children }: { children: ReactNode }) {
  const transport = useMemo(() => httpTransport({ url: '/api/ai' }), [])
  return <AIRuntimeProvider transport={transport}>{children}</AIRuntimeProvider>
}
