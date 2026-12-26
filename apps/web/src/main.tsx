import React from 'react'
import ReactDOM from 'react-dom/client'
import { HostManager } from './hosts/HostManager'
import './styles.css'
import { registerServiceWorker } from './sw-register'

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <HostManager />
  </React.StrictMode>,
)

registerServiceWorker()
