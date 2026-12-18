import { computed, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { useUiStore } from '@/stores/ui'
import { usePreferencesStore } from '@/stores/preferences'
import { useReviewedStore } from '@/stores/reviewed'
import { supportsStructuredFilter, unreviewedFilter } from '@/utils/reviewedFilter'
import type {
  BulkIdResponse,
  ImmichAsset,
  ImmichAlbum,
  ImmichTag,
  MetadataSearchRequest,
  MetadataSearchResponse,
  RandomSearchRequest,
  SearchFilter,
  ServerVersion,
} from '@/types/immich'

// HTTP error from Immich; the status tells a missing permission from a temporary failure
class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message)
  }
}

export function useImmich() {
  const authStore = useAuthStore()
  const uiStore = useUiStore()
  const preferencesStore = usePreferencesStore()
  const reviewedStore = useReviewedStore()

  const currentAsset = ref<ImmichAsset | null>(null)
  const nextAsset = ref<ImmichAsset | null>(null)
  const pendingAssets = ref<ImmichAsset[]>([])
  const error = ref<string | null>(null)
  const SKIP_VIDEOS_BATCH_SIZE = 10
  const SKIP_VIDEOS_MAX_ATTEMPTS = 5
  const CHRONO_PAGE_SIZE = 50
  const RANDOM_BATCH_SIZE = 5
  const RANDOM_MAX_ATTEMPTS = 20
  const TAG_BATCH_SIZE = 500

  const albumsCache = ref<ImmichAlbum[] | null>(null)
  // Albums that contain an asset (#20), by asset id; requests in flight are shared
  const assetAlbums = ref<Record<string, ImmichAlbum[]>>({})
  const assetAlbumRequests = new Map<string, Promise<ImmichAlbum[] | null>>()
  // Set while a delete waits for confirmation because the asset is in an album (#20)
  const deleteConfirmation = ref<{ asset: ImmichAsset; albums: ImmichAlbum[] } | null>(null)

  const chronologicalQueue = ref<ImmichAsset[]>([])
  // Page after the last one loaded, and whether that was the last page
  let chronologicalPage = 1
  let chronologicalExhausted = false
  // Cursor per page when the structured filter is used (Immich v3.2+)
  const chronologicalCursors = new Map<number, string>()
  // Assets already queued in this flow: pages overlap after stepping back
  const chronologicalSeen = new Set<string>()
  // Assets that left the search results (trashed, tagged, ...) since the last page was requested
  const leftResults = new Set<string>()
  let preloadRequest: Promise<void> | null = null
  let chronologicalRequest: Promise<void> | null = null
  // Bumped on every reset so responses from a previous flow are dropped
  let reviewFlowGeneration = 0

  // null until GET /server/version answered; requests in flight are shared
  const serverVersion = ref<ServerVersion | null>(null)
  let serverVersionRequest: Promise<ServerVersion | null> | null = null
  const supportsReviewedFilter = computed(() => supportsStructuredFilter(serverVersion.value))
  let warnedUnsupportedFilter = false

  // Reviewed tag ids by tag value (null: looked up, doesn't exist yet)
  const reviewedTagIds = new Map<string, string | null>()
  const reviewedTagRequests = new Map<string, Promise<string>>()
  // Tag id the "Not reviewed" filter of the current review flow excludes
  let flowTagId: { generation: number; request: Promise<string | null> } | null = null
  // Immich refused tagging (missing permission, no tag API): reviews are only tracked locally
  let taggingUnavailable = false
  let warnedForeignAsset = false
  // Tag requests run one after another, so an undo never overtakes the tagging it reverts
  let tagQueue: Promise<unknown> = Promise.resolve()

  type ReviewAction = {
    asset: ImmichAsset
    type: 'keep' | 'delete' | 'keepToAlbum'
    albumName?: string
    // Id of the reviewed tag if this action added it (null: tag off, already tagged, or failed)
    tagged?: Promise<string | null>
  }

  const actionHistory = ref<ReviewAction[]>([])

  function isReviewable(asset: ImmichAsset): boolean {
    if (reviewedStore.isReviewed(asset.id)) return false
    if (uiStore.skipVideos && asset.type === 'VIDEO') return false
    return true
  }

  function resetReviewFlow() {
    reviewFlowGeneration++
    chronologicalQueue.value = []
    chronologicalPage = 1
    chronologicalExhausted = false
    chronologicalCursors.clear()
    chronologicalSeen.clear()
    leftResults.clear()
    chronologicalRequest = null
    preloadRequest = null
    flowTagId = null
    nextAsset.value = null
    pendingAssets.value = []
    actionHistory.value = []
    deleteConfirmation.value = null
  }

  // Album filter from the settings (#20), same fields for random and metadata search.
  // "Not reviewed" uses the structured filter instead (see resolveSearchFilter).
  function applyAlbumFilter(body: RandomSearchRequest | MetadataSearchRequest) {
    const filter = preferencesStore.albumFilter
    if (filter.type === 'not-in-album') {
      body.isNotInAlbum = true
    } else if (filter.type === 'album') {
      body.albumIds = [filter.albumId]
    }
  }

  watch(
    () => [authStore.serverUrl, authStore.currentUserName],
    () => {
      albumsCache.value = null
      assetAlbums.value = {}
      serverVersion.value = null
      serverVersionRequest = null
      warnedUnsupportedFilter = false
      reviewedTagIds.clear()
      reviewedTagRequests.clear()
      taggingUnavailable = false
      warnedForeignAsset = false
      resetReviewFlow()
    }
  )

  // Changing the tag settings is a reason to try again
  watch(
    () => preferencesStore.reviewedTag,
    () => {
      taggingUnavailable = false
    }
  )

  // fetch() only reports "Failed to fetch" / "NetworkError ..." / "Load failed"; name the likely cause
  function describeNetworkError(url: string): string {
    const target = new URL(url, window.location.href)
    if (window.location.protocol === 'https:' && target.protocol === 'http:') {
      return `The browser blocked the request to ${target.origin}: this page uses HTTPS, the Immich server URL uses HTTP. Use an https:// server URL.`
    }
    if (target.origin === window.location.origin) {
      return `Could not reach the built-in Immich proxy at ${target.origin}.`
    }
    return `Could not reach Immich at ${target.origin}. Check the server URL and that Immich (or its reverse proxy) allows CORS requests from ${window.location.origin}, or use the built-in proxy of the Docker image (see README).`
  }

  function describeHttpError(response: Response, errorText: string): string {
    try {
      const errorJson = JSON.parse(errorText)
      // Immich v2 validation errors use a message array, v3 adds an errors array
      let message = Array.isArray(errorJson.message) ? errorJson.message.join('; ') : errorJson.message
      if (Array.isArray(errorJson.errors) && errorJson.errors.length > 0) {
        const details = errorJson.errors
          .map((e: { path?: unknown; message?: string }) => {
            const path = Array.isArray(e.path) ? e.path.join('.') : e.path
            return path ? `${path}: ${e.message}` : e.message
          })
          .filter(Boolean)
          .join('; ')
        if (details) message = `${message || 'Validation failed'} (${details})`
      }
      if (message || errorJson.error) return message || errorJson.error
    } catch {
      // Not JSON, e.g. an HTML error page from a reverse proxy
    }

    if (authStore.useBuiltInProxy && [502, 503, 504].includes(response.status)) {
      return `The built-in proxy could not reach Immich (HTTP ${response.status}). Check the container logs; set IMMICH_URL if the container needs another address to reach Immich.`
    }
    if (response.status === 404) {
      return `API error: 404 - ${response.url || 'endpoint'} not found. Does the server URL point to Immich?`
    }
    const text = errorText.trim()
    const detail = text && !text.startsWith('<') && text.length <= 200 ? ` - ${text}` : ''
    return `API error: ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${detail}`
  }

  // Generic Immich API request helper
  async function apiRequest<T>(
    endpoint: string,
    options: RequestInit = {}
  ): Promise<T> {
    if (!authStore.immichBaseUrl) {
      throw new Error('Immich server URL is not configured')
    }

    const normalizedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`
    const url = `${authStore.apiBaseUrl}${normalizedEndpoint}`
    if (!/^https?:\/\//i.test(url)) {
      throw new Error(`Invalid Immich server URL "${authStore.serverUrl}": it must start with http:// or https://`)
    }
    const headers: HeadersInit = {
      'x-api-key': authStore.apiKey,
      'Accept': 'application/json',
      ...options.headers,
    }

    // Add Content-Type for non-GET requests with body
    if (options.body && typeof options.body === 'string') {
      (headers as Record<string, string>)['Content-Type'] = 'application/json'
    }

    let response: Response
    try {
      response = await fetch(url, {
        ...options,
        headers,
      })
    } catch (e) {
      console.error(`[Immich] ${options.method || 'GET'} ${url} failed:`, e)
      throw new Error(describeNetworkError(url))
    }

    if (!response.ok) {
      throw new ApiError(describeHttpError(response, await response.text()), response.status)
    }

    // Handle empty
    const text = await response.text()
    if (!text) return {} as T
    try {
      return JSON.parse(text)
    } catch {
      // Typically index.html of a web app, i.e. the server URL is not the Immich server
      throw new Error(`Unexpected response from ${url} (not JSON). Does the server URL point to Immich?`)
    }
  }

  // Server version, or null if it could not be loaded (then treated as too old for the structured filter)
  function ensureServerVersion(): Promise<ServerVersion | null> {
    if (serverVersion.value) return Promise.resolve(serverVersion.value)
    if (serverVersionRequest) return serverVersionRequest

    const request: Promise<ServerVersion | null> = apiRequest<ServerVersion>('/server/version')
      .then((version) => {
        if (typeof version?.major !== 'number' || typeof version?.minor !== 'number') return null
        if (serverVersionRequest === request) serverVersion.value = version
        return version
      })
      .catch((e) => {
        console.warn('Failed to load the Immich server version:', e)
        return null
      })
      .finally(() => {
        if (serverVersionRequest === request) serverVersionRequest = null
      })
    serverVersionRequest = request
    return request
  }

  function reviewedTagName(): string {
    return preferencesStore.reviewedTag.name
  }

  // Id of the existing reviewed tag (GET /tags, needs tag.read), null if missing or not readable
  async function lookupReviewedTagId(): Promise<string | null> {
    const name = reviewedTagName()
    const known = reviewedTagIds.get(name)
    if (known !== undefined) return known
    try {
      const tags = await apiRequest<ImmichTag[]>('/tags')
      const tag = Array.isArray(tags) ? tags.find((item) => item.value === name) : undefined
      // Don't overwrite an id that a concurrent upsert found
      if (!reviewedTagIds.get(name)) reviewedTagIds.set(name, tag?.id ?? null)
      return reviewedTagIds.get(name) ?? null
    } catch (e) {
      console.warn(`Could not look up the "${name}" tag, so "Not reviewed" does not exclude tagged photos:`, e)
      return null
    }
  }

  // Id of the reviewed tag, created if missing (PUT /tags is an upsert, needs tag.create)
  function ensureReviewedTag(): Promise<string> {
    const name = reviewedTagName()
    const known = reviewedTagIds.get(name)
    if (known) return Promise.resolve(known)
    const inFlight = reviewedTagRequests.get(name)
    if (inFlight) return inFlight

    const request = apiRequest<ImmichTag[]>('/tags', {
      method: 'PUT',
      body: JSON.stringify({ tags: [name] }),
    })
      .then((tags) => {
        const list = Array.isArray(tags) ? tags : []
        const tag = list.find((item) => item.value === name) ?? list[0]
        if (!tag?.id) throw new Error(`Immich did not return the "${name}" tag`)
        reviewedTagIds.set(name, tag.id)
        return tag.id
      })
      .finally(() => reviewedTagRequests.delete(name))
    reviewedTagRequests.set(name, request)
    return request
  }

  function enqueueTagRequest<T>(task: () => Promise<T>): Promise<T> {
    const result = tagQueue.then(task)
    tagQueue = result.catch(() => {})
    return result
  }

  // 403: the API key lacks a tag permission, 404: server without this tag API
  function isTaggingUnsupported(e: unknown): boolean {
    return e instanceof ApiError && (e.status === 403 || e.status === 404)
  }

  function describeBulkError(result: BulkIdResponse): string {
    if (result.error === 'no_permission') return 'no permission for this asset'
    if (result.error === 'not_found') return 'asset not found'
    return result.error || 'unknown error'
  }

  // Tags a reviewed asset if the setting is on. Resolves to the tag id if this call added the tag,
  // null if the asset already had it or tagging failed (reported as a toast, the review still counts).
  function tagReviewedAsset(asset: ImmichAsset): Promise<string | null> | undefined {
    if (!preferencesStore.reviewedTag.enabled) return undefined
    const name = reviewedTagName()
    return enqueueTagRequest(async () => {
      if (taggingUnavailable) return null
      const tagId = await ensureReviewedTag()
      const results = await apiRequest<BulkIdResponse[]>(`/tags/${tagId}/assets`, {
        method: 'PUT',
        body: JSON.stringify({ ids: [asset.id] }),
      })
      const result = Array.isArray(results) ? results.find((item) => item.id === asset.id) : undefined
      if (!result || result.success || result.error === 'duplicate') {
        noteLeftResults(asset.id, 'tag')
        return result?.error === 'duplicate' ? null : tagId
      }
      if (result.error === 'no_permission') {
        // Only the owner can tag an asset, e.g. not the photos a partner shares
        if (!warnedForeignAsset) {
          warnedForeignAsset = true
          uiStore.toast('Photos of other users cannot be tagged. Their review is only saved in this browser.', 'info', 5000)
        }
        return null
      }
      throw new Error(describeBulkError(result))
    }).catch((e) => {
      console.error('Failed to add the reviewed tag:', e)
      if (isTaggingUnsupported(e)) {
        taggingUnavailable = true
        uiStore.toast(`Reviews are only saved in this browser, Immich refused the "${name}" tag: ${e.message}`, 'info', 6000)
        return null
      }
      // The tag may have been deleted in Immich: look it up again next time
      reviewedTagIds.delete(name)
      uiStore.toast(`Could not add the "${name}" tag: ${e instanceof Error ? e.message : e}`, 'error', 4000)
      return null
    })
  }

  // Undo: remove the tag again, but only if the undone action added it
  function untagReviewedAsset(action: ReviewAction): void {
    const tagged = action.tagged
    if (!tagged) return
    enqueueTagRequest(async () => {
      const tagId = await tagged
      if (!tagId) return
      await apiRequest(`/tags/${tagId}/assets`, {
        method: 'DELETE',
        body: JSON.stringify({ ids: [action.asset.id] }),
      })
    }).catch((e) => {
      console.error('Failed to remove the reviewed tag:', e)
      uiStore.toast(`Could not remove the "${reviewedTagName()}" tag: ${e instanceof Error ? e.message : e}`, 'error', 4000)
    })
  }

  // One-time migration: tag everything kept on this device before the setting was turned on
  async function tagKeptAssets(): Promise<{ tagged: number; alreadyTagged: number; failed: number; error?: string }> {
    const ids = reviewedStore.keptIds()
    return enqueueTagRequest(async () => {
      const tagId = await ensureReviewedTag()
      const summary: { tagged: number; alreadyTagged: number; failed: number; error?: string } = {
        tagged: 0,
        alreadyTagged: 0,
        failed: 0,
      }
      for (let start = 0; start < ids.length; start += TAG_BATCH_SIZE) {
        const batch = ids.slice(start, start + TAG_BATCH_SIZE)
        try {
          const results = await apiRequest<BulkIdResponse[]>(`/tags/${tagId}/assets`, {
            method: 'PUT',
            body: JSON.stringify({ ids: batch }),
          })
          const byId = new Map((Array.isArray(results) ? results : []).map((item) => [item.id, item]))
          for (const id of batch) {
            const result = byId.get(id)
            if (result?.success || result?.error === 'duplicate') noteLeftResults(id, 'tag')
            if (result?.success) summary.tagged++
            else if (result?.error === 'duplicate') summary.alreadyTagged++
            else summary.failed++
          }
        } catch (e) {
          console.error('Failed to tag kept assets:', e)
          summary.failed += batch.length
          summary.error ??= e instanceof Error ? e.message : String(e)
        }
      }
      if (summary.tagged > 0) taggingUnavailable = false
      return summary
    })
  }

  // Structured filter for "Not reviewed", or null to send the flat fields (other filters, or a
  // server older than v3.2, where "Not reviewed" falls back to the whole library)
  async function resolveSearchFilter(): Promise<SearchFilter | null> {
    if (preferencesStore.albumFilter.type !== 'not-reviewed') return null
    const version = await ensureServerVersion()
    if (!supportsStructuredFilter(version)) {
      if (!warnedUnsupportedFilter) {
        warnedUnsupportedFilter = true
        uiStore.toast('"Not reviewed" needs Immich v3.2 or newer. Showing all photos.', 'info', 4000)
      }
      return null
    }
    // One lookup per review flow, so all pages of a flow use the same filter
    if (!flowTagId || flowTagId.generation !== reviewFlowGeneration) {
      flowTagId = { generation: reviewFlowGeneration, request: lookupReviewedTagId() }
    }
    const filter = unreviewedFilter(await flowTagId.request)
    if (uiStore.skipVideos) {
      filter.type = { eq: 'IMAGE' }
    }
    return filter
  }

  function noMatchMessage(): string {
    if (preferencesStore.albumFilter.type === 'not-reviewed') {
      return supportsReviewedFilter.value
        ? 'Nothing left to review: every photo is a favorite, in an album or tagged as reviewed.'
        : 'No unreviewed assets found. Clear the reviewed cache to start over.'
    }
    return 'No unreviewed photos match the album filter. Change it in the settings.'
  }

  // Test connection
  async function testConnection(): Promise<boolean> {
    try {
      uiStore.setLoading(true, 'Testing connection...')
      await apiRequest('/users/me')
      return true
    } catch (e) {
      console.error('[Immich] Connection test failed:', e)
      error.value = e instanceof Error ? e.message : 'Connection failed'
      return false
    } finally {
      uiStore.setLoading(false)
    }
  }

  // Fetch a random asset
  async function fetchRandomAsset(): Promise<ImmichAsset | null> {
    try {
      const filter = await resolveSearchFilter()
      const attempts = uiStore.skipVideos ? SKIP_VIDEOS_MAX_ATTEMPTS : RANDOM_MAX_ATTEMPTS
      for (let attempt = 0; attempt < attempts; attempt++) {
        const size = uiStore.skipVideos ? SKIP_VIDEOS_BATCH_SIZE : RANDOM_BATCH_SIZE
        let body: RandomSearchRequest
        if (filter) {
          body = { size, filter }
        } else {
          // Explicit: Immich v3 otherwise also returns hidden assets (e.g. live photo video parts)
          body = { size, visibility: 'timeline' }
          if (uiStore.skipVideos) {
            body.type = 'IMAGE'
          }
          applyAlbumFilter(body)
        }
        // GET /assets/random was removed in Immich v3; POST /search/random works on v1.116+
        const assets = await apiRequest<ImmichAsset[]>('/search/random', {
          method: 'POST',
          body: JSON.stringify(body),
        })
        if (!assets || assets.length === 0) {
          continue
        }

        // The asset on screen isn't reviewed yet, so the preload must skip it explicitly
        const candidate = assets.find((asset) => isReviewable(asset) && asset.id !== currentAsset.value?.id)
        if (candidate) return candidate
      }

      if (preferencesStore.albumFilter.type !== 'all') {
        throw new Error(noMatchMessage())
      }
      if (uiStore.skipVideos) {
        throw new Error('No unreviewed photos found after skipping videos.')
      }
      throw new Error('No unreviewed assets found. Clear the reviewed cache to start over.')
    } catch (e) {
      console.error('Failed to fetch random asset:', e)
      throw e
    }
  }

  async function fetchChronologicalBatch(
    page: number,
    cursor: string | undefined
  ): Promise<{ items: ImmichAsset[]; nextPage: number | null; cursor?: string }> {
    const direction = preferencesStore.reviewOrder === 'chronological-desc' ? 'desc' : 'asc'
    const filter = await resolveSearchFilter()
    if (filter) {
      // The structured shape pages with a cursor; page/order are deprecated flat fields
      const body: MetadataSearchRequest = {
        size: CHRONO_PAGE_SIZE,
        filter,
        orderBy: { field: 'fileCreatedAt', direction },
      }
      if (cursor) body.cursor = cursor
      const response = await apiRequest<MetadataSearchResponse>('/search/metadata', {
        method: 'POST',
        body: JSON.stringify(body),
      })
      const nextCursor = response?.assets?.nextCursor || undefined
      return {
        items: response?.assets?.items ?? [],
        nextPage: nextCursor ? page + 1 : null,
        cursor: nextCursor,
      }
    }

    const body: MetadataSearchRequest = {
      order: direction,
      page,
      size: CHRONO_PAGE_SIZE,
      // Explicit: Immich v3 otherwise also returns hidden assets (e.g. live photo video parts)
      visibility: 'timeline',
    }
    applyAlbumFilter(body)

    const response = await apiRequest<MetadataSearchResponse>('/search/metadata', {
      method: 'POST',
      body: JSON.stringify(body),
    })

    const items = response?.assets?.items ?? []
    const rawNextPage = response?.assets?.nextPage
    let nextPage: number | null = null
    if (rawNextPage === undefined) {
      // Server without nextPage: keep going while pages are full
      nextPage = items.length === CHRONO_PAGE_SIZE ? page + 1 : null
    } else if (rawNextPage !== null) {
      const parsed = Number(rawNextPage)
      nextPage = Number.isInteger(parsed) && parsed > page ? parsed : null
    }

    return { items, nextPage }
  }

  // Immich pages by offset (its cursor is an encoded offset too), so every asset that leaves the
  // results moves the rest forward, and the next page would skip as many unreviewed assets.
  // Call this once the change is applied on the server, see loadChronologicalBatch().
  function noteLeftResults(assetId: string, change: 'trash' | 'album' | 'favorite' | 'tag'): void {
    const filter = preferencesStore.albumFilter.type
    const leaves =
      change === 'trash' ||
      filter === 'not-reviewed' ||
      (filter === 'not-in-album' && change === 'album')
    if (leaves) leftResults.add(assetId)
  }

  async function fetchNextChronologicalAsset(): Promise<ImmichAsset | null> {
    while (chronologicalQueue.value.length === 0) {
      if (chronologicalExhausted && leftResults.size === 0) {
        // Tagging runs in the background and may still change what the last page skipped
        await tagQueue
        if (chronologicalExhausted && leftResults.size === 0) break
      }
      await loadChronologicalBatch()
    }

    return chronologicalQueue.value.shift() || null
  }

  // Current asset and preload share one in-flight request, so a page is never fetched twice
  // and callers never spin while another request is running. Errors propagate to the caller.
  function loadChronologicalBatch(): Promise<void> {
    if (chronologicalRequest) return chronologicalRequest

    const generation = reviewFlowGeneration
    const request = (async () => {
      // Step back over the pages the results moved by. One extra page, because assets may have
      // left before or after the last page was read.
      const left = [...leftResults]
      if (left.length === 0 && chronologicalExhausted) return
      const stepBack = left.length > 0 ? Math.ceil(left.length / CHRONO_PAGE_SIZE) + 1 : 0
      const page = Math.max(1, chronologicalPage - stepBack)
      leftResults.clear()
      let batch
      try {
        batch = await fetchChronologicalBatch(page, chronologicalCursors.get(page))
      } catch (e) {
        if (generation === reviewFlowGeneration) left.forEach((id) => leftResults.add(id))
        throw e
      }
      if (generation !== reviewFlowGeneration) return
      chronologicalExhausted = batch.nextPage === null
      chronologicalPage = batch.nextPage ?? page + 1
      if (batch.cursor) chronologicalCursors.set(chronologicalPage, batch.cursor)
      for (const asset of batch.items) {
        if (chronologicalSeen.has(asset.id) || !isReviewable(asset)) continue
        chronologicalSeen.add(asset.id)
        chronologicalQueue.value.push(asset)
      }
    })().finally(() => {
      if (chronologicalRequest === request) {
        chronologicalRequest = null
      }
    })
    chronologicalRequest = request
    return request
  }

  async function fetchNextAsset(): Promise<ImmichAsset | null> {
    while (pendingAssets.value.length > 0) {
      const pending = pendingAssets.value.shift()
      if (pending && !reviewedStore.isReviewed(pending.id)) {
        return pending
      }
    }
    if (preferencesStore.reviewOrder !== 'random') {
      return fetchNextChronologicalAsset()
    }
    return fetchRandomAsset()
  }

  // Load initial and preload next
  async function loadInitialAsset(resetFlow: boolean = true): Promise<void> {
    try {
      uiStore.setLoading(true, 'Loading photo...')
      error.value = null

      if (resetFlow) {
        resetReviewFlow()
      }
      // Swiped before the preload finished: show that asset, a second fetch would skip it
      if (preloadRequest) await preloadRequest
      const preloaded = nextAsset.value
      nextAsset.value = null
      currentAsset.value =
        preloaded && !reviewedStore.isReviewed(preloaded.id) ? preloaded : await fetchNextAsset()

      if (currentAsset.value) {
        preloadNextAsset()
      } else {
        if (preferencesStore.albumFilter.type === 'not-reviewed') {
          error.value = noMatchMessage()
        } else if (preferencesStore.albumFilter.type !== 'all') {
          error.value = 'No photos match the album filter. Change it in the settings.'
        } else if (preferencesStore.reviewOrder !== 'random') {
          error.value = uiStore.skipVideos
            ? 'No photos found in chronological mode after skipping videos.'
            : 'No photos found in chronological mode.'
        } else {
          error.value = uiStore.skipVideos
            ? 'No photos were found after skipping videos. Try turning off Skip Videos mode.'
            : 'No photos found in your library'
        }
      }
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Failed to load photo'
    } finally {
      uiStore.setLoading(false)
    }
  }

  // Preload next; callers share the request in flight
  function preloadNextAsset(): Promise<void> {
    if (preloadRequest) return preloadRequest

    const generation = reviewFlowGeneration
    const request = (async () => {
      const asset = await fetchNextAsset()
      if (!asset || generation !== reviewFlowGeneration) return
      if (nextAsset.value) {
        // An undo lined up another asset in the meantime
        pendingAssets.value.push(asset)
        return
      }
      nextAsset.value = asset

      const url = getAssetThumbnailUrl(asset.id, 'preview')
      if (!url) return
      fetch(url, {
        headers: getAuthHeaders(),
      }).catch(() => {})
    })()
      .catch((e) => {
        console.error('Failed to preload next asset:', e)
      })
      .finally(() => {
        if (preloadRequest === request) preloadRequest = null
      })
    preloadRequest = request
    return request
  }

  // Re-useable helper to show an asset and ensure we have a sensible "next" lined up
  function setCurrentAssetWithFallback(asset: ImmichAsset, resumeAsset: ImmichAsset | null): void {
    currentAsset.value = asset

    if (resumeAsset && resumeAsset.id !== asset.id) {
      nextAsset.value = resumeAsset
    } else if (!nextAsset.value) {
      preloadNextAsset()
    }
  }

  function enqueuePendingAsset(asset: ImmichAsset | null): void {
    if (!asset || reviewedStore.isReviewed(asset.id)) return
    pendingAssets.value = [
      asset,
      ...pendingAssets.value.filter((item) => item.id !== asset.id),
    ]
  }

  // Move to the next asset
  function moveToNextAsset(): void {
    const next = nextAsset.value
    nextAsset.value = null
    if (next && !reviewedStore.isReviewed(next.id)) {
      currentAsset.value = next
      preloadNextAsset()
    } else {
      loadInitialAsset(false)
    }
  }

  // Get asset thumbnail URL
  function getAssetThumbnailUrl(assetId: string, size: 'thumbnail' | 'preview' = 'preview'): string {
    if (!authStore.immichBaseUrl) {
      return ''
    }
    return `${authStore.apiBaseUrl}/assets/${assetId}/thumbnail?size=${size}`
  }

  function getAssetOriginalUrl(assetId: string): string {
    if (!authStore.immichBaseUrl) {
      return ''
    }
    return `${authStore.apiBaseUrl}/assets/${assetId}/original`
  }

  // Get headers for image requests
  function getAuthHeaders(): Record<string, string> {
    return {
      'x-api-key': authStore.apiKey,
    }
  }

  async function fetchAlbums(force: boolean = false): Promise<ImmichAlbum[]> {
    if (albumsCache.value && !force) {
      return albumsCache.value
    }

    // Fetch owned + shared albums
    const [ownedAlbums, sharedAlbums] = await Promise.all([
      apiRequest<ImmichAlbum[]>('/albums'),
      apiRequest<ImmichAlbum[]>('/albums?shared=true'),
    ])

    // Merge & deduplicate (by id)
    const albumMap = new Map<string, ImmichAlbum>()
    for (const album of ownedAlbums) {
      albumMap.set(album.id, album)
    }
    for (const album of sharedAlbums) {
      if (!albumMap.has(album.id)) {
        albumMap.set(album.id, album)
      }
    }

    const albums = Array.from(albumMap.values())
    albumsCache.value = albums
    return albums
  }

  // Albums containing the asset; null if they could not be loaded (e.g. no album.read permission)
  function fetchAssetAlbums(assetId: string): Promise<ImmichAlbum[] | null> {
    const cached = assetAlbums.value[assetId]
    if (cached) return Promise.resolve(cached)
    const inFlight = assetAlbumRequests.get(assetId)
    if (inFlight) return inFlight

    const request = apiRequest<ImmichAlbum[]>(`/albums?assetId=${encodeURIComponent(assetId)}`)
      .then((albums) => {
        const list = Array.isArray(albums) ? albums : []
        assetAlbums.value = { ...assetAlbums.value, [assetId]: list }
        return list
      })
      .catch((e) => {
        console.warn('Failed to load albums of asset:', e)
        return null
      })
      .finally(() => assetAlbumRequests.delete(assetId))
    assetAlbumRequests.set(assetId, request)
    return request
  }

  const currentAssetAlbums = computed(() =>
    currentAsset.value ? assetAlbums.value[currentAsset.value.id] ?? null : null
  )

  // Load album membership for the visible asset and the preloaded one
  watch(
    () => [currentAsset.value?.id, nextAsset.value?.id],
    (ids) => {
      for (const id of ids) {
        if (id) fetchAssetAlbums(id)
      }
    }
  )

  async function addAssetToAlbum(albumId: string, assetId: string): Promise<void> {
    await apiRequest(`/albums/${albumId}/assets`, {
      method: 'PUT',
      body: JSON.stringify({
        ids: [assetId],
      }),
    })
  }

  // Delete asset (move to trash)
  async function deleteAsset(assetId: string, force: boolean = false): Promise<boolean> {
    try {
      await apiRequest('/assets', {
        method: 'DELETE',
        body: JSON.stringify({
          ids: [assetId],
          force,
        }),
      })
      return true
    } catch (e) {
      console.error('Failed to delete asset:', e)
      error.value = e instanceof Error ? e.message : 'Failed to delete photo'
      return false
    }
  }

  // Restore asset from trash
  async function restoreAsset(assetId: string): Promise<boolean> {
    try {
      await apiRequest('/trash/restore/assets', {
        method: 'POST',
        body: JSON.stringify({
          ids: [assetId],
        }),
      })
      return true
    } catch (e) {
      console.error('Failed to restore asset:', e)
      error.value = e instanceof Error ? e.message : 'Failed to restore photo'
      return false
    }
  }

  // Keep
  async function keepPhoto(): Promise<void> {
    if (!currentAsset.value) return
    const assetToKeep = currentAsset.value
    actionHistory.value.push({ asset: assetToKeep, type: 'keep', tagged: tagReviewedAsset(assetToKeep) })
    reviewedStore.markReviewed(assetToKeep.id, 'keep')
    uiStore.incrementKept()
    uiStore.toast('Photo kept ✓', 'success', 1500)
    moveToNextAsset()
  }

  async function keepPhotoToAlbum(album: ImmichAlbum): Promise<void> {
    if (!currentAsset.value) return

    const assetToKeep = currentAsset.value
    try {
      await addAssetToAlbum(album.id, assetToKeep.id)
      noteLeftResults(assetToKeep.id, 'album')
      const known = assetAlbums.value[assetToKeep.id]
      if (known && !known.some((item) => item.id === album.id)) {
        assetAlbums.value = { ...assetAlbums.value, [assetToKeep.id]: [...known, album] }
      }
      preferencesStore.setLastUsedAlbumId(album.id)
      actionHistory.value.push({
        asset: assetToKeep,
        type: 'keepToAlbum',
        albumName: album.albumName,
        tagged: tagReviewedAsset(assetToKeep),
      })
      reviewedStore.markReviewed(assetToKeep.id, 'keep')
      uiStore.incrementKept()
      uiStore.toast(`Added to ${album.albumName}`, 'success', 1800)
      moveToNextAsset()
    } catch (e) {
      console.error('Failed to add asset to album:', e)
      uiStore.toast('Failed to add to album', 'error')
    }
  }

  async function toggleFavorite(): Promise<void> {
    if (!currentAsset.value) return

    const assetToUpdate = currentAsset.value
    const nextFavorite = !assetToUpdate.isFavorite

    try {
      const updatedAsset = { ...assetToUpdate, isFavorite: nextFavorite }

      await apiRequest(`/assets/${assetToUpdate.id}`, {
        method: 'PUT',
        body: JSON.stringify({ isFavorite: nextFavorite }),
      })

      currentAsset.value = updatedAsset

      if (nextFavorite) {
        noteLeftResults(updatedAsset.id, 'favorite')
        actionHistory.value.push({ asset: updatedAsset, type: 'keep', tagged: tagReviewedAsset(updatedAsset) })
        reviewedStore.markReviewed(updatedAsset.id, 'keep')
        uiStore.incrementKept()
        uiStore.toast('Favorited ✓', 'success', 1500)
        moveToNextAsset()
      } else {
        uiStore.toast('Removed from favorites', 'info', 1500)
      }
    } catch (e) {
      console.error('Failed to update favorite:', e)
      uiStore.toast('Failed to update favorite', 'error')
    }
  }

  // Delete; assets that are in an album need a confirmation first (#20)
  let deletingAssetId: string | null = null
  async function deletePhoto(): Promise<void> {
    if (!currentAsset.value) return

    const assetToDelete = currentAsset.value
    // A second swipe/keypress while this one is running would delete twice and skip an asset
    if (deletingAssetId === assetToDelete.id) return
    deletingAssetId = assetToDelete.id
    try {
      const albums = await fetchAssetAlbums(assetToDelete.id)
      if (currentAsset.value?.id !== assetToDelete.id) return
      if (albums && albums.length > 0) {
        deleteConfirmation.value = { asset: assetToDelete, albums }
        return
      }
      await trashAsset(assetToDelete)
    } finally {
      deletingAssetId = null
    }
  }

  async function confirmDelete(): Promise<void> {
    const confirmation = deleteConfirmation.value
    deleteConfirmation.value = null
    if (confirmation && currentAsset.value?.id === confirmation.asset.id) {
      await trashAsset(confirmation.asset)
    }
  }

  function cancelDelete(): void {
    deleteConfirmation.value = null
  }

  async function trashAsset(assetToDelete: ImmichAsset): Promise<void> {
    const success = await deleteAsset(assetToDelete.id)

    if (success) {
      noteLeftResults(assetToDelete.id, 'trash')
      actionHistory.value.push({ asset: assetToDelete, type: 'delete' })
      reviewedStore.markReviewed(assetToDelete.id, 'delete')
      uiStore.incrementDeleted()
      uiStore.toast('Photo deleted', 'info', 1500)
      moveToNextAsset()
    } else {
      uiStore.toast('Failed to delete photo', 'error')
    }
  }

  // Undo last action (keep/delete/album)
  async function undoLastAction(): Promise<void> {
    const lastAction = actionHistory.value.pop()
    if (!lastAction) {
      uiStore.toast('Nothing to undo', 'info', 1500)
      return
    }

    const assetToResumeAfterUndo = currentAsset.value
    const preloadedAfterResume = nextAsset.value

    if (lastAction.type === 'delete') {
      const success = await restoreAsset(lastAction.asset.id)
      if (!success) {
        actionHistory.value.push(lastAction)
        uiStore.toast('Failed to restore photo', 'error')
        return
      }

      reviewedStore.unmarkReviewed(lastAction.asset.id)
      uiStore.decrementDeleted()
      uiStore.toast(`${lastAction.asset.originalFileName} was restored`, 'success', 2500)
      if (preloadedAfterResume?.id !== assetToResumeAfterUndo?.id) {
        enqueuePendingAsset(preloadedAfterResume)
      }
      setCurrentAssetWithFallback(lastAction.asset, assetToResumeAfterUndo)
      return
    }

    reviewedStore.unmarkReviewed(lastAction.asset.id)
    untagReviewedAsset(lastAction)
    uiStore.decrementKept()
    if (lastAction.type === 'keepToAlbum' && lastAction.albumName) {
      uiStore.toast(`Back to photo (in ${lastAction.albumName})`, 'info', 2000)
    } else {
      uiStore.toast('Back to previous photo', 'info', 1500)
    }
    if (preloadedAfterResume?.id !== assetToResumeAfterUndo?.id) {
      enqueuePendingAsset(preloadedAfterResume)
    }
    setCurrentAssetWithFallback(lastAction.asset, assetToResumeAfterUndo)
  }

  const canUndo = computed(() => actionHistory.value.length > 0)

  return {
    currentAsset,
    nextAsset,
    error,
    testConnection,
    loadInitialAsset,
    keepPhoto,
    keepPhotoToAlbum,
    toggleFavorite,
    deletePhoto,
    confirmDelete,
    cancelDelete,
    deleteConfirmation,
    currentAssetAlbums,
    undoLastAction,
    canUndo,
    getAssetThumbnailUrl,
    getAssetOriginalUrl,
    getAuthHeaders,
    fetchAlbums,
    addAssetToAlbum,
    ensureServerVersion,
    supportsReviewedFilter,
    tagKeptAssets,
  }
}
