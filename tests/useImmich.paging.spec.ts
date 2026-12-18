import { createPinia, setActivePinia } from 'pinia'
import { vi } from 'vitest'
import { useImmich } from '@/composables/useImmich'
import { useAuthStore } from '@/stores/auth'
import { usePreferencesStore } from '@/stores/preferences'
import type { AlbumFilter } from '@/stores/preferences'

// A small Immich: pages by offset like the real one, and reviewed assets leave the results
function fakeImmich(count: number) {
  const library = Array.from({ length: count }, (_, i) => ({ id: `a${i}`, type: 'IMAGE', originalFileName: `a${i}.jpg` }))
  const trashed = new Set<string>()
  const tagged = new Set<string>()
  const inAlbum = new Set<string>()
  let searches = 0

  const respond = async (path: string, method: string, body: any): Promise<unknown> => {
    if (path === '/server/version') return { major: 3, minor: 4, patch: 1 }
    if (path === '/tags') return [{ id: 'tag-1', name: 'reviewed', value: 'immich-swipe/reviewed' }]
    if (path === '/tags/tag-1/assets') {
      // Slower than the next swipe, as tagging runs in the background
      await new Promise((resolve) => setTimeout(resolve, 2))
      body.ids.forEach((id: string) => tagged.add(id))
      return body.ids.map((id: string) => ({ id, success: true }))
    }
    if (path === '/assets' && method === 'DELETE') return body.ids.forEach((id: string) => trashed.add(id))
    if (path === '/albums/album-1/assets') return body.ids.forEach((id: string) => inAlbum.add(id))
    if (path === '/albums') return []
    if (path === '/search/metadata') {
      searches++
      const offset = body.filter ? Number(body.cursor ?? 0) : (body.page - 1) * body.size
      const results = library.filter(({ id }) => {
        if (trashed.has(id)) return false
        if (body.filter) return !inAlbum.has(id) && !(body.filter.tagIds && tagged.has(id))
        return !(body.isNotInAlbum && inAlbum.has(id))
      })
      const end = offset + body.size
      const more = results.length > end
      return {
        assets: {
          items: results.slice(offset, end),
          nextPage: more && !body.filter ? String(body.page + 1) : null,
          nextCursor: more && body.filter ? String(end) : null,
        },
      }
    }
    return {}
  }

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname.replace(/^\/api/, '')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    return new Response(JSON.stringify((await respond(path, init?.method ?? 'GET', body)) ?? {}))
  }))
  return { ids: library.map(({ id }) => id), searches: () => searches }
}

describe('useImmich chronological paging while the results shrink', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    useAuthStore().setConfig('http://immich.example.com', 'api-key', 'Alice')
    usePreferencesStore().setReviewOrder('chronological')
  })

  afterEach(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    vi.unstubAllGlobals()
  })

  async function reviewAll(
    immich: ReturnType<typeof useImmich>,
    act: (index: number) => Promise<void>
  ): Promise<string[]> {
    const shown: string[] = []
    await immich.loadInitialAsset()
    while (immich.currentAsset.value && shown.length < 1000) {
      const id = immich.currentAsset.value.id
      await act(shown.length)
      shown.push(id)
      await vi.waitFor(() => expect(immich.currentAsset.value?.id).not.toBe(id), { interval: 1 })
    }
    return shown
  }

  const album = { id: 'album-1', albumName: 'Family' }
  const cases: [string, AlbumFilter, (immich: ReturnType<typeof useImmich>, index: number) => Promise<void>][] = [
    ['keeping with "Not reviewed"', { type: 'not-reviewed' }, (immich) => immich.keepPhoto()],
    ['trashing in the whole library', { type: 'all' }, (immich) => immich.deletePhoto()],
    ['adding to an album with "No album"', { type: 'not-in-album' }, (immich) => immich.keepPhotoToAlbum(album)],
    [
      'mixing keep and trash with "Not reviewed"',
      { type: 'not-reviewed' },
      (immich, index) => (index % 3 ? immich.keepPhoto() : immich.deletePhoto()),
    ],
  ]

  it.each(cases)('shows every asset once when %s', async (_name, filter, act) => {
    const server = fakeImmich(230)
    usePreferencesStore().setAlbumFilter(filter)
    const immich = useImmich()

    expect(await reviewAll(immich, (index) => act(immich, index))).toEqual(server.ids)
  })

  it('does not read pages twice while the results stay the same', async () => {
    const server = fakeImmich(230)
    const immich = useImmich()

    expect(await reviewAll(immich, () => immich.keepPhoto())).toEqual(server.ids)
    expect(server.searches()).toBe(5)
  })
})
