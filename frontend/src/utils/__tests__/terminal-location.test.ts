import { describe, expect, it } from 'vitest'
import { paneFromLocation, updatePaneLocation } from '../terminal-location'

describe('pane links', () => {
  it('shares the HTTP document between new links and the root shell', () => {
    const url = new URL('http://192.0.2.1:7682/?theme=dark')
    updatePaneLocation(url, 'w1:p3', true)
    expect(url.search).toBe('?theme=dark')
    expect(url.hash).toBe('#mux=herdr&pane=w1%3Ap3')
    expect(paneFromLocation(url)).toBe('w1:p3')
    updatePaneLocation(url, 't4', false)
    expect(paneFromLocation(url)).toBe('t4')
    updatePaneLocation(url, null, true)
    expect(url.href).toBe('http://192.0.2.1:7682/?theme=dark')
    expect(paneFromLocation(url)).toBeNull()
  })

  it('preserves explicit query links and unrelated anchors', () => {
    const url = new URL('https://example.org/?mux=herdr&pane=old#section')
    updatePaneLocation(url, 'new', true)
    expect(url.search).toBe('?mux=herdr&pane=new')
    expect(url.hash).toBe('#section')
    url.hash = '#mux=herdr&pane=conflict'
    expect(paneFromLocation(url)).toBe('new')
    updatePaneLocation(url, null, true)
    expect(paneFromLocation(url)).toBeNull()
    url.hash = '#section'
    updatePaneLocation(url, 't3', true)
    expect(url.hash).toBe('#section')
    expect(paneFromLocation(url)).toBe('t3')
  })
})
