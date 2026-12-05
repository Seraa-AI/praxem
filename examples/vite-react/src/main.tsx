import { NotesRoot } from '@praxem-examples/notes/web'
import { createRoot } from 'react-dom/client'

const root = document.getElementById('root')
if (!root) throw new Error('No #root element')
createRoot(root).render(<NotesRoot host="Vite + React" />)
