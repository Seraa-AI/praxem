'use client'

import type { Transport } from '@ai-runtime/core'
import { createContext, useContext, useMemo, type ReactNode } from 'react'

const TransportContext = createContext<Transport | null>(null)

export interface AIRuntimeProviderProps {
  transport: Transport
  children: ReactNode
}

export function AIRuntimeProvider({ transport, children }: AIRuntimeProviderProps) {
  const value = useMemo(() => transport, [transport])
  return <TransportContext.Provider value={value}>{children}</TransportContext.Provider>
}

export function useTransport(): Transport {
  const transport = useContext(TransportContext)
  if (!transport) throw new Error('useTransport must be used inside <AIRuntimeProvider>')
  return transport
}
