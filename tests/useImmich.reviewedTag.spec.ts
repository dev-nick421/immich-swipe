import { createPinia, setActivePinia } from 'pinia'
import { vi } from 'vitest'
import type { Mock } from 'vitest'
import { useImmich } from '@/composables/useImmich'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import { usePreferencesStore } from '@/stores/preferences'
import { useReviewedStore } from '@/stores/reviewed'
import { unreviewedFilter } from '@/utils/reviewedFilter'
import type { ImmichAsset } from '@/types/immich'

const TAG_ID = '11111111-1111-4111-8111-111111111111'

function makeAsset(id: string): ImmichAsset {
  const now = new Date().toISOString()
  return {
    id,
    deviceAssetId: `da-${id}`,
    ownerId: 'owner-1',
    deviceId: 'device-1',
    type: 'IMAGE',
    originalPath: `/tmp/${id}.jpg`,
    originalFileName: `${id}.jpg`,
    fileCreatedAt: now,
    fileModifiedAt: now,
    localDateTime: now,
    updatedAt: now,
    isFavorite: false,
    isArchived: false,
    isTrashed: false,
    isOffline: false,
    hasMetadata: false,
  }
}

type Handler = (body: Record<string, unknown>) => unknown

// Routes are "METHOD /path" (path below /api, without query); handlers return JSON or a Response
function mockFetch(routes: Record<string, Handler>): Mock {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString())
    const path = url.pathname.replace(/^\/api/, '')
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    const handler = routes[`${init?.method ?? 'GET'} ${path}`]
    if (!handler) return new Response('{}', { status: 200 })
    const result = await handler(body)
    return result instanceof Response ? result : new Response(JSON.stringify(result))
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

function bodiesOf(fetchMock: Mock, method: string, path: string): Record<string, unknown>[] {
  return fetchMock.mock.calls
    .filter(([input, init]) => (init?.method ?? 'GET') === method && new URL(String(input)).pathname === `/api${path}`)
    .map(([, init]) => (typeof init?.body === 'string' ? JSON.parse(init.body) : {}))
}

const v341 = () => ({ major: 3, minor: 4, patch: 1, prerelease: null, featureLevel: 0 })
const existingTag = () => [
  { id: 'other-tag', name: 'reviewed', value: 'reviewed' },
  { id: TAG_ID, name: 'reviewed', value: 'immich-swipe/reviewed' },
]

const flush = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('unreviewedFilter', () => {
  it('matches the shared "not reviewed" definition', () => {
    expect(unreviewedFilter(TAG_ID)).toEqual({
      visibility: { eq: 'timeline' },
      isFavorite: { eq: false },
      hasAlbums: { eq: false },
      tagIds: { none: [TAG_ID] },
    })
    // Without a tag (not created yet / no tag.read) the tag condition is left out
    expect(unreviewedFilter(null)).toEqual({
      visibility: { eq: 'timeline' },
      isFavorite: { eq: false },
      hasAlbums: { eq: false },
    })
  })
})

describe('useImmich "Not reviewed" filter', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    useAuthStore().setConfig('http://immich.example.com', 'api-key', 'Alice')
    usePreferencesStore().setAlbumFilter({ type: 'not-reviewed' })
  })

  afterEach(async () => {
    await flush()
    vi.unstubAllGlobals()
  })

  it('random mode sends only the structured filter on Immich v3.2+', async () => {
    const fetchMock = mockFetch({
      'GET /server/version': v341,
      'GET /tags': existingTag,
      'POST /search/random': () => [makeAsset('a1'), makeAsset('a2')],
    })

    const immich = useImmich()
    await immich.loadInitialAsset()

    expect(immich.error.value).toBeNull()
    expect(immich.currentAsset.value?.id).toBe('a1')
    // Flat fields (visibility, type, isNotInAlbum, ...) can't be combined with filter
    expect(bodiesOf(fetchMock, 'POST', '/search/random')[0]).toEqual({ size: 5, filter: unreviewedFilter(TAG_ID) })
    // The tag lookup runs once per review flow, not per request
    expect(bodiesOf(fetchMock, 'GET', '/tags')).toHaveLength(1)
  })

  it('adds the image type to the filter when skipping videos', async () => {
    const fetchMock = mockFetch({
      'GET /server/version': v341,
      'GET /tags': existingTag,
      'POST /search/random': () => [makeAsset('a1')],
    })
    useUiStore().toggleSkipVideos()

    await useImmich().loadInitialAsset()

    expect(bodiesOf(fetchMock, 'POST', '/search/random')[0]).toEqual({
      size: 10,
      filter: { ...unreviewedFilter(TAG_ID), type: { eq: 'IMAGE' } },
    })
  })

  it('leaves the tag condition out while the tag does not exist', async () => {
    const fetchMock = mockFetch({
      'GET /server/version': v341,
      'GET /tags': () => [],
      'POST /search/random': () => [makeAsset('a1')],
    })

    await useImmich().loadInitialAsset()

    expect(bodiesOf(fetchMock, 'POST', '/search/random')[0]).toEqual({ size: 5, filter: unreviewedFilter(null) })
  })

  it('chronological mode pages with orderBy and nextCursor instead of page/order', async () => {
    const fetchMock = mockFetch({
      'GET /server/version': v341,
      'GET /tags': existingTag,
      'POST /search/metadata': (body) =>
        body.cursor
          ? { assets: { items: [makeAsset('c2')], nextCursor: null } }
          : { assets: { items: [makeAsset('c1')], nextCursor: 'cursor-2' } },
    })
    usePreferencesStore().setReviewOrder('chronological-desc')

    const immich = useImmich()
    await immich.loadInitialAsset()
    await vi.waitFor(() => expect(immich.nextAsset.value?.id).toBe('c2'))

    expect(immich.currentAsset.value?.id).toBe('c1')
    const orderBy = { field: 'fileCreatedAt', direction: 'desc' }
    expect(bodiesOf(fetchMock, 'POST', '/search/metadata')).toEqual([
      { size: 50, filter: unreviewedFilter(TAG_ID), orderBy },
      { size: 50, filter: unreviewedFilter(TAG_ID), orderBy, cursor: 'cursor-2' },
    ])
  })

  it('falls back to the flat request on servers older than v3.2', async () => {
    const fetchMock = mockFetch({
      'GET /server/version': () => ({ major: 2, minor: 5, patch: 6 }),
      'POST /search/random': () => [makeAsset('a1')],
    })
    const uiStore = useUiStore()

    const immich = useImmich()
    await immich.loadInitialAsset()

    expect(immich.currentAsset.value?.id).toBe('a1')
    expect(immich.supportsReviewedFilter.value).toBe(false)
    expect(bodiesOf(fetchMock, 'POST', '/search/random')[0]).toEqual({ size: 5, visibility: 'timeline' })
    expect(bodiesOf(fetchMock, 'GET', '/tags')).toHaveLength(0)
    expect(uiStore.toastMessage).toContain('v3.2')
  })

  it('names the reason when nothing is left to review', async () => {
    mockFetch({
      'GET /server/version': v341,
      'GET /tags': existingTag,
      'POST /search/metadata': () => ({ assets: { items: [], nextCursor: null } }),
    })
    usePreferencesStore().setReviewOrder('chronological')

    const immich = useImmich()
    await immich.loadInitialAsset()

    expect(immich.error.value).toContain('Nothing left to review')
  })
})

describe('useImmich reviewed tag', () => {
  let fetchMock: Mock
  let tagAssetResults: (ids: string[]) => unknown

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    useAuthStore().setConfig('http://immich.example.com', 'api-key', 'Alice')
    tagAssetResults = (ids) => ids.map((id) => ({ id, success: true }))
    fetchMock = mockFetch({
      'PUT /tags': (body) => (body.tags as string[]).map((name) => ({ id: TAG_ID, name, value: name })),
      [`PUT /tags/${TAG_ID}/assets`]: (body) => tagAssetResults(body.ids as string[]),
      [`DELETE /tags/${TAG_ID}/assets`]: (body) => (body.ids as string[]).map((id) => ({ id, success: true })),
      'POST /search/random': () => [makeAsset('next-1'), makeAsset('next-2')],
    })
  })

  afterEach(async () => {
    await flush()
    vi.unstubAllGlobals()
  })

  function setup() {
    const immich = useImmich()
    immich.currentAsset.value = makeAsset('a1')
    return immich
  }

  it('keep upserts the tag and tags the asset', async () => {
    const immich = setup()
    await immich.keepPhoto()
    await flush()

    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toEqual([{ tags: ['immich-swipe/reviewed'] }])
    expect(bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`)).toEqual([{ ids: ['a1'] }])
    expect(useReviewedStore().isReviewed('a1')).toBe(true)
  })

  it('uses the configured tag name and upserts it only once', async () => {
    usePreferencesStore().setReviewedTagName('  swipe/done  ')
    const immich = setup()
    await immich.keepPhoto()
    immich.currentAsset.value = makeAsset('a2')
    await immich.keepPhoto()
    await flush()

    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toEqual([{ tags: ['swipe/done'] }])
    expect(bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`)).toEqual([{ ids: ['a1'] }, { ids: ['a2'] }])
  })

  it('favorite and add-to-album tag the asset too', async () => {
    const immich = setup()
    await immich.toggleFavorite()
    immich.currentAsset.value = makeAsset('a2')
    await immich.keepPhotoToAlbum({ id: 'album-1', albumName: 'Family' })
    await flush()

    expect(bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`)).toEqual([{ ids: ['a1'] }, { ids: ['a2'] }])
  })

  it('swipe left still only trashes', async () => {
    const immich = setup()
    await immich.deletePhoto()
    await flush()

    expect(bodiesOf(fetchMock, 'DELETE', '/assets')).toEqual([{ ids: ['a1'], force: false }])
    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toHaveLength(0)
    expect(bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`)).toHaveLength(0)
  })

  it('undo removes the tag it added', async () => {
    const immich = setup()
    await immich.keepPhoto()
    await vi.waitFor(() => expect(immich.currentAsset.value?.id).toBe('next-1'))
    await immich.undoLastAction()
    await flush()

    expect(immich.currentAsset.value?.id).toBe('a1')
    expect(bodiesOf(fetchMock, 'DELETE', `/tags/${TAG_ID}/assets`)).toEqual([{ ids: ['a1'] }])
  })

  it('undo keeps a tag the asset already had', async () => {
    tagAssetResults = (ids) => ids.map((id) => ({ id, success: false, error: 'duplicate' }))
    const immich = setup()
    await immich.keepPhoto()
    await immich.undoLastAction()
    await flush()

    expect(bodiesOf(fetchMock, 'DELETE', `/tags/${TAG_ID}/assets`)).toHaveLength(0)
  })

  it('does nothing with tags while the setting is off', async () => {
    usePreferencesStore().setReviewedTagEnabled(false)
    const immich = setup()
    await immich.keepPhoto()
    await immich.undoLastAction()
    await flush()

    const tagCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes('/tags'))
    expect(tagCalls).toHaveLength(0)
  })

  it('reports a failed tag request but still counts the review, and tries again', async () => {
    fetchMock = mockFetch({
      'PUT /tags': () => new Response(JSON.stringify({ message: 'Database is down' }), { status: 500 }),
      'POST /search/random': () => [makeAsset('next-1')],
    })
    const uiStore = useUiStore()
    const immich = setup()
    await immich.keepPhoto()
    await flush()

    expect(uiStore.keptCount).toBe(1)
    expect(useReviewedStore().isReviewed('a1')).toBe(true)
    expect(uiStore.toastType).toBe('error')
    expect(uiStore.toastMessage).toContain('Database is down')

    immich.currentAsset.value = makeAsset('a2')
    await immich.keepPhoto()
    await flush()
    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toHaveLength(2)
  })

  it('says once that a tag permission is missing, then only tracks locally', async () => {
    fetchMock = mockFetch({
      'PUT /tags': () => new Response(JSON.stringify({ message: 'Missing required permission: tag.create' }), { status: 403 }),
      'POST /search/random': () => [makeAsset('next-1')],
    })
    const uiStore = useUiStore()
    const toast = vi.spyOn(uiStore, 'toast')
    const notices = () => toast.mock.calls.filter(([message]) => message.includes('tag.create'))
    const immich = setup()
    for (const id of ['a1', 'a2', 'a3']) {
      immich.currentAsset.value = makeAsset(id)
      await immich.keepPhoto()
      await flush()
    }

    expect(notices()).toHaveLength(1)
    expect(notices()[0][1]).toBe('info')
    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toHaveLength(1)
    expect(useReviewedStore().keptIds()).toEqual(['a1', 'a2', 'a3'])

    // Changing the setting tries again
    usePreferencesStore().setReviewedTagName('other')
    immich.currentAsset.value = makeAsset('a4')
    await flush()
    await immich.keepPhoto()
    await flush()
    expect(bodiesOf(fetchMock, 'PUT', '/tags')).toHaveLength(2)
  })

  it('says once that photos of other users cannot be tagged, and keeps tagging own photos', async () => {
    tagAssetResults = (ids) =>
      ids.map((id) => (id.startsWith('partner') ? { id, success: false, error: 'no_permission' } : { id, success: true }))
    const toast = vi.spyOn(useUiStore(), 'toast')
    const immich = setup()
    for (const id of ['partner-1', 'partner-2', 'own-1']) {
      immich.currentAsset.value = makeAsset(id)
      await immich.keepPhoto()
      await flush()
    }

    expect(toast.mock.calls.filter(([message]) => message.includes('other users'))).toHaveLength(1)
    expect(bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`)).toHaveLength(3)
    expect(useReviewedStore().isReviewed('partner-1')).toBe(true)
  })

  it('tags every asset kept in this browser, in batches', async () => {
    const reviewed = useReviewedStore()
    const ids = Array.from({ length: 501 }, (_, i) => `kept-${i}`)
    ids.forEach((id) => reviewed.markReviewed(id, 'keep'))
    reviewed.markReviewed('deleted-1', 'delete')
    tagAssetResults = (batch) =>
      batch.map((id) =>
        id === 'kept-0'
          ? { id, success: false, error: 'duplicate' }
          : id === 'kept-1'
            ? { id, success: false, error: 'not_found' }
            : { id, success: true }
      )

    const summary = await useImmich().tagKeptAssets()

    const batches = bodiesOf(fetchMock, 'PUT', `/tags/${TAG_ID}/assets`).map((body) => body.ids as string[])
    expect(batches.map((batch) => batch.length)).toEqual([500, 1])
    expect(batches.flat()).toEqual(ids)
    expect(summary).toEqual({ tagged: 499, alreadyTagged: 1, failed: 1 })
  })
})
