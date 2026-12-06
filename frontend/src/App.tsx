import { useEffect, useState } from 'react'
import { TerminalProvider } from './contexts/TerminalContext'
import { ServerEventsProvider } from './contexts/ServerEventsContext'
import { Layout } from './components/Layout'
import { Terminal } from './components/Terminal'
import { paneFromLocation } from './utils/terminal-location'
import { markStartup } from './utils/startup-timing'

function App() {
  const [navigation, setNavigation] = useState(0)
  useEffect(() => {
    markStartup('react-mounted')
    window.dispatchEvent(new Event('vibeterm:ready'))
    const setVh = () => {
      const vh = window.innerHeight * 0.01
      document.documentElement.style.setProperty('--vh', `${vh}px`)
    }
    setVh()
    window.addEventListener('resize', setVh)
    // Opening another fragment link is a browser navigation. Retire the old
    // controller and its UI (including copy/compose dialogs) together.
    const onHashChange = (event: HashChangeEvent) => {
      if (paneFromLocation(new URL(event.oldURL)) !== paneFromLocation(new URL(event.newURL))) {
        setNavigation(value => value + 1)
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('resize', setVh)
      window.removeEventListener('hashchange', onHashChange)
    }
  }, [])

  return (
    <TerminalProvider key={navigation}>
      <ServerEventsProvider>
        <Layout>
          <Terminal />
        </Layout>
      </ServerEventsProvider>
    </TerminalProvider>
  )
}

export default App
