import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { usePreferencesStore } from '@/stores/preferences'
import { useAuthStore } from '@/stores/auth'

describe('preferences store', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('persists review order and hotkeys', async () => {
    const auth = useAuthStore()
    auth.setConfig('http://server-a', 'key-a', 'Alice')

    const prefs = usePreferencesStore()
    prefs.setReviewOrder('chronological')
    prefs.setHotkey('1', 'album-a')
    prefs.setLastUsedAlbumId('album-a')
    await nextTick()

    const keys = Object.keys(localStorage).filter((k) => k.startsWith('immich-swipe-preferences'))
    expect(keys.length).toBe(1)

    const stored = JSON.parse(localStorage.getItem(keys[0]) || '{}')
    expect(stored.reviewOrder).toBe('chronological')
    expect(stored.albumHotkeys['1']).toBe('album-a')
    expect(stored.lastUsedAlbumId).toBe('album-a')

    // Recreate store to ensure rehydrate works
    const prefsReloaded = usePreferencesStore()
    expect(prefsReloaded.reviewOrder).toBe('chronological')
    expect(prefsReloaded.albumHotkeys['1']).toBe('album-a')
  })

  it('persists the album filter and ignores invalid stored values', async () => {
    const auth = useAuthStore()
    auth.setConfig('http://server-a', 'key-a', 'Alice')
    const prefs = usePreferencesStore()
    prefs.setAlbumFilter({ type: 'album', albumId: 'album-1', albumName: 'Family' })
    await nextTick()

    const key = Object.keys(localStorage).find((k) => k.startsWith('immich-swipe-preferences'))!
    expect(JSON.parse(localStorage.getItem(key) || '{}').albumFilter).toEqual({
      type: 'album',
      albumId: 'album-1',
      albumName: 'Family',
    })

    localStorage.setItem(key, JSON.stringify({ reviewOrder: 'random', albumFilter: { type: 'album' } }))
    setActivePinia(createPinia())
    useAuthStore().setConfig('http://server-a', 'key-a', 'Alice')
    expect(usePreferencesStore().albumFilter).toEqual({ type: 'all' })
  })

  it('turns the reviewed tag on by default and persists changes', async () => {
    useAuthStore().setConfig('http://server-a', 'key-a', 'Alice')
    const prefs = usePreferencesStore()
    expect(prefs.reviewedTag).toEqual({ enabled: true, name: 'immich-swipe/reviewed' })

    prefs.setReviewedTagEnabled(false)
    prefs.setReviewedTagName('  done  ')
    prefs.setAlbumFilter({ type: 'not-reviewed' })
    await nextTick()

    setActivePinia(createPinia())
    useAuthStore().setConfig('http://server-a', 'key-a', 'Alice')
    const reloaded = usePreferencesStore()
    expect(reloaded.reviewedTag).toEqual({ enabled: false, name: 'done' })
    expect(reloaded.albumFilter).toEqual({ type: 'not-reviewed' })

    // An empty name falls back to the default
    reloaded.setReviewedTagName('   ')
    expect(reloaded.reviewedTag.name).toBe('immich-swipe/reviewed')
    // Immich drops empty path segments, so the lookup by value must not expect them
    reloaded.setReviewedTagName('/swipe//done/')
    expect(reloaded.reviewedTag.name).toBe('swipe/done')
  })

  it('switches namespace when user changes', async () => {
    const auth = useAuthStore()
    auth.setConfig('http://server-a', 'key-a', 'Alice')
    const prefs = usePreferencesStore()
    prefs.setHotkey('2', 'album-a2')
    await nextTick()

    auth.setConfig('http://server-b', 'key-b', 'Bob')
    await nextTick()
    // Preferences should reset for the new namespace
    expect(prefs.reviewOrder).toBe('random')
    expect(Object.keys(prefs.albumHotkeys).length).toBe(0)

    const keys = Object.keys(localStorage).filter((k) => k.startsWith('immich-swipe-preferences'))
    expect(keys.length).toBe(2)
  })
})
