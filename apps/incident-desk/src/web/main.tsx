import { PraxemProvider } from '@praxem/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { client } from './client'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('No #root element')

createRoot(root).render(
  <StrictMode>
    <PraxemProvider client={client}>
      <App />
    </PraxemProvider>
  </StrictMode>,
)
