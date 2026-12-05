'use client'

import type { Client } from '@praxem/client'
import type { App } from '@praxem/core'
import { createContext, useContext, useEffect, type ReactNode } from 'react'

const ClientContext = createContext<Client<any> | null>(null)

export interface PraxemProviderProps {
  client: Client<any>
  children: ReactNode
}

export function PraxemProvider({ client, children }: PraxemProviderProps) {
  useEffect(() => {
    client.connect()
  }, [client])

  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function usePraxemClient<A extends App<any> = App<any>>(): Client<A> {
  const client = useContext(ClientContext)
  if (!client) throw new Error('usePraxemClient must be used inside <PraxemProvider>')
  return client as Client<A>
}
