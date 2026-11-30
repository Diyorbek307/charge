import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import { SyncProvider } from './lib/sync'
import { I18nProvider } from './lib/i18n'
import './index.css'
import { initAnalytics } from './landing/analytics'
import { initMonitoring } from './lib/monitoring'
import { reloadForNewBuild } from './lib/reloadForNewBuild'
import { inNativeShell } from './lib/site'
import { inTelegram } from './lib/telegram'

// In the store app and in Telegram the app should feel like an app: no pinch or double-tap zoom
// of the whole page, as on a website (the map still zooms with two fingers on its own).
if (inNativeShell() || inTelegram()) {
  document.querySelector('meta[name="viewport"]')?.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover')
  for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, e => e.preventDefault(), { passive: false })
  // Nor does an app let a long press select its words or offer to copy or save its pictures (index.css).
  document.documentElement.classList.add('pg-native')
  document.addEventListener('contextmenu', e => {
    if (!(e.target as Element | null)?.closest?.('input, textarea, [contenteditable="true"]')) e.preventDefault()
  })
}

initAnalytics()
initMonitoring()
// An invite link (?ref=CODE) keeps the friend's code for the sign-up form.
try {
  const ref = new URLSearchParams(window.location.search).get('ref')
  if (ref) localStorage.setItem('pg-ref', ref.toUpperCase().slice(0, 12))
} catch {
  /* private mode: the code can still be typed */
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <I18nProvider>
      <SyncProvider>
        <App />
      </SyncProvider>
    </I18nProvider>
  </React.StrictMode>,
)

// A part of the old build asked for after a deploy: reload once to get the new one.
window.addEventListener('vite:preloadError', event => {
  if (reloadForNewBuild((event as Event & { payload?: unknown }).payload)) event.preventDefault()
})

// The same when a half-old, half-new build throws while starting, in one of our own files.
window.addEventListener('error', event => {
  if ((event.filename ?? '').includes('/assets/')) reloadForNewBuild(event.error ?? event.message)
})

// Offline support. Registered after load so it never competes with the first
// paint, and skipped on the dev server where it would cache stale modules.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* offline support is a bonus, not a requirement */
    })
  })
}
