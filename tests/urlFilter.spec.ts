import { captureUrlFilter, consumeUrlFilter } from '@/utils/urlFilter'

describe('?filter= URL parameter', () => {
  beforeEach(() => {
    sessionStorage.clear()
    consumeUrlFilter()
  })

  afterEach(() => {
    window.history.replaceState(null, '', '/')
  })

  it('captures not-reviewed once and removes it from the address bar', () => {
    window.history.replaceState(null, '', '/?filter=not-reviewed&x=1#top')

    captureUrlFilter()

    expect(window.location.search).toBe('?x=1')
    expect(window.location.hash).toBe('#top')
    expect(consumeUrlFilter()).toEqual({ type: 'not-reviewed' })
    expect(consumeUrlFilter()).toBeNull()
  })

  it('survives a reload before the review screen opens (login redirect)', () => {
    window.history.replaceState(null, '', '/?filter=not-in-album')
    captureUrlFilter()

    // Same tab, new page load: only sessionStorage is left
    expect(sessionStorage.getItem('immich-swipe-url-filter')).toBe('not-in-album')
  })

  it('ignores unknown values', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    window.history.replaceState(null, '', '/?filter=everything')

    captureUrlFilter()

    expect(window.location.search).toBe('')
    expect(consumeUrlFilter()).toBeNull()
    warn.mockRestore()
  })

  it('does nothing without the parameter', () => {
    window.history.replaceState(null, '', '/?x=1')
    captureUrlFilter()
    expect(window.location.search).toBe('?x=1')
    expect(consumeUrlFilter()).toBeNull()
  })
})
