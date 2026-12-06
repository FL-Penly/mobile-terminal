// A fragment selects a pane without creating a different HTTP cache entry.
// Explicit query targets take precedence for previously shared links.
const hasQueryTarget = (url: URL) => url.searchParams.has('mux') || url.searchParams.has('pane')
const hasPaneFragment = (url: URL) => url.hash.startsWith('#mux=herdr&pane=')

export const paneFromLocation = (url: URL): string | null => {
  const params = hasQueryTarget(url) || !hasPaneFragment(url)
    ? url.searchParams
    : new URLSearchParams(url.hash.slice(1))
  return params.get('mux') === 'herdr' ? params.get('pane') || null : null
}

export const updatePaneLocation = (url: URL, paneId: string | null, preferFragment: boolean): void => {
  const fragment = hasPaneFragment(url)
  if (!hasQueryTarget(url) && (fragment || (preferFragment && !url.hash))) {
    url.hash = paneId ? new URLSearchParams({ mux: 'herdr', pane: paneId }).toString() : ''
    return
  }
  if (fragment) url.hash = ''
  if (paneId) {
    url.searchParams.set('mux', 'herdr')
    url.searchParams.set('pane', paneId)
  } else {
    url.searchParams.delete('mux')
    url.searchParams.delete('pane')
  }
}
