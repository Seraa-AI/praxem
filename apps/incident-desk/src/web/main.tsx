import { NodaProvider } from '@praxem/react'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { client } from './client'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('No #root element')

createRoot(root).render(
  <StrictMode>
    <NodaProvider client={client}>
      <App />
    </NodaProvider>
  </StrictMode>,
)
