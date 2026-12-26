import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { tryRecoverFromChunkError } from './chunkRecovery'
import './index.css'
import './console.css'
import './overview.css'
import './management.css'

window.addEventListener('vite:preloadError', (event) => {
  if (tryRecoverFromChunkError()) {
    event.preventDefault()
  }
})

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
