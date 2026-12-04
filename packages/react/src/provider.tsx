'use client'

import type { Client } from '@praxem/client'
import type { App } from '@praxem/core'
import { createContext, useContext, useEffect, type ReactNode } from 'react'

const ClientContext = createContext<Client<any> | null>(null)

export interface NodaProviderProps {
  client: Client<any>
  children: ReactNode
}

export function NodaProvider({ client, children }: NodaProviderProps) {
  useEffect(() => {
    client.connect()
  }, [client])

  return <ClientContext.Provider value={client}>{children}</ClientContext.Provider>
}

export function useNodaClient<A extends App<any> = App<any>>(): Client<A> {
  const client = useContext(ClientContext)
  if (!client) throw new Error('useNodaClient must be used inside <NodaProvider>')
  return client as Client<A>
}
