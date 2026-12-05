import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App.tsx'
import { markStartup } from './utils/startup-timing'
import './styles/index.css'

markStartup('entry')

if ('serviceWorker' in navigator) {
  let controller = navigator.serviceWorker.controller
  let refreshing = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    const previous = controller
    controller = navigator.serviceWorker.controller
    // The first claim already controls this network-loaded document. Reload
    // only when a different worker replaces a version the page was using.
    if (!previous || !controller || controller === previous) return
    if (!refreshing) {
      refreshing = true
      window.location.reload()
    }
  })

  navigator.serviceWorker.register('/sw.js').then((reg) => {
    setInterval(() => reg.update(), 60_000)

    const onNewSW = () => {
      reg.waiting?.postMessage({ type: 'SKIP_WAITING' })
    }

    if (reg.waiting) onNewSW()
    reg.addEventListener('updatefound', () => {
      const newSW = reg.installing
      newSW?.addEventListener('statechange', () => {
        if (newSW.state === 'installed' && navigator.serviceWorker.controller) {
          onNewSW()
        }
      })
    })
  }).catch(err => console.warn('[SW] registration failed:', err))
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
)
