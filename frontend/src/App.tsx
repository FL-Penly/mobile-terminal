import { useCallback, useEffect, useState } from 'react'
import { TerminalProvider, useTerminal } from './contexts/TerminalContext'
import { ServerEventsProvider } from './contexts/ServerEventsContext'
import { Layout } from './components/Layout'
import { Terminal } from './components/Terminal'
import { paneFromLocation } from './utils/terminal-location'
import { markStartup } from './utils/startup-timing'
import { currentTargetRevision } from './utils/terminal-target-change'

const SavedUpload: React.FC<{ path: string; dismiss: () => void }> = ({ path, dismiss }) => {
  const { connectionState, sendInput } = useTerminal()
  return (
    <aside aria-label="已上传文件" className="shrink-0 border-t border-border-subtle bg-bg-secondary px-3 py-2 text-sm text-text-primary">
      <p role="status">文件已保存。请选择要插入路径的终端，或复制路径。</p>
      <input aria-label="已保存的文件路径" value={path} readOnly onFocus={event => event.currentTarget.select()}
        className="my-2 w-full rounded bg-bg-primary p-2 font-mono" />
      <div className="flex justify-end gap-3">
        <button onClick={dismiss} className="px-2 py-1">关闭</button>
        <button disabled={connectionState !== 'connected'} className="px-2 py-1 text-accent-blue disabled:opacity-50"
          onClick={() => { if (currentTargetRevision() !== null && sendInput(path).ok) dismiss() }}>插入当前终端</button>
      </div>
    </aside>
  )
}

function App() {
  const [navigation, setNavigation] = useState(0)
  const [savedUploads, setSavedUploads] = useState<string[]>([])
  const retainUpload = useCallback((path: string) => setSavedUploads(previous => [...previous, path]), [])
  useEffect(() => {
    markStartup('react-mounted')
    window.dispatchEvent(new Event('vibeterm:ready'))
    // Opening another fragment link is a browser navigation. Retire the old
    // controller and its UI (including copy/compose dialogs) together.
    const onHashChange = (event: HashChangeEvent) => {
      if (paneFromLocation(new URL(event.oldURL)) !== paneFromLocation(new URL(event.newURL))) {
        setNavigation(value => value + 1)
      }
    }
    window.addEventListener('hashchange', onHashChange)
    return () => {
      window.removeEventListener('hashchange', onHashChange)
    }
  }, [])

  return (
    <TerminalProvider key={navigation} onUnsentUpload={retainUpload}>
      <ServerEventsProvider>
        <Layout uploadReceipt={savedUploads.length > 0 && <SavedUpload path={savedUploads[0]} dismiss={() => setSavedUploads(paths => paths.slice(1))} />}>
          <Terminal />
        </Layout>
      </ServerEventsProvider>
    </TerminalProvider>
  )
}

export default App
