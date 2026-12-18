import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useAuthStore } from '@/stores/auth'
import { DEFAULT_REVIEWED_TAG } from '@/utils/reviewedFilter'

type ReviewOrder = 'random' | 'chronological' | 'chronological-desc'

// Which assets to review: everything, only assets in no album, one album (#20), or assets
// without any review signal (no favorite, no album, no reviewed tag; Immich v3.2+)
export type AlbumFilter =
  | { type: 'all' }
  | { type: 'not-reviewed' }
  | { type: 'not-in-album' }
  | { type: 'album'; albumId: string; albumName: string }

interface StoredPreferences {
  reviewOrder: ReviewOrder
  albumHotkeys: Record<string, string>
  lastUsedAlbumId: string | null
  albumFilter?: AlbumFilter
  reviewedTag?: ReviewedTagSettings
}

// On by default: keep/favorite/add-to-album also add an Immich tag, so the user's other devices see the review
export interface ReviewedTagSettings {
  enabled: boolean
  name: string
}

function defaultReviewedTag(): ReviewedTagSettings {
  return { enabled: true, name: DEFAULT_REVIEWED_TAG }
}

// Immich drops empty path segments: "/a//b/" is stored as "a/b"
function normalizeTagName(name: string): string {
  return name.trim().split('/').filter(Boolean).join('/') || DEFAULT_REVIEWED_TAG
}

function parseReviewedTag(value: unknown): ReviewedTagSettings {
  const tag = value as Partial<ReviewedTagSettings> | null
  return {
    enabled: tag?.enabled !== false,
    name: normalizeTagName(typeof tag?.name === 'string' ? tag.name : ''),
  }
}

function parseAlbumFilter(value: unknown): AlbumFilter {
  const filter = value as Partial<{ type: string; albumId: string; albumName: string }> | null
  if (filter?.type === 'not-in-album') return { type: 'not-in-album' }
  if (filter?.type === 'not-reviewed') return { type: 'not-reviewed' }
  if (filter?.type === 'album' && typeof filter.albumId === 'string' && filter.albumId) {
    return { type: 'album', albumId: filter.albumId, albumName: filter.albumName || 'Album' }
  }
  return { type: 'all' }
}

const STORAGE_PREFIX = 'immich-swipe-preferences'

export const usePreferencesStore = defineStore('preferences', () => {
  const authStore = useAuthStore()

  const reviewOrder = ref<ReviewOrder>('random')
  const albumHotkeys = ref<Record<string, string>>({})
  const lastUsedAlbumId = ref<string | null>(null)
  const albumFilter = ref<AlbumFilter>({ type: 'all' })
  const reviewedTag = ref<ReviewedTagSettings>(defaultReviewedTag())

  const initialized = ref(false)

  const storageKey = computed(() => {
    const server = authStore.serverUrl || 'unknown-server'
    const user = authStore.currentUserName || 'default-user'
    return `${STORAGE_PREFIX}:${server}:${user}`
  })

  function loadFromStorage() {
    initialized.value = false
    const raw = localStorage.getItem(storageKey.value)
    if (!raw) {
      reviewOrder.value = 'random'
      albumHotkeys.value = {}
      lastUsedAlbumId.value = null
      albumFilter.value = { type: 'all' }
      reviewedTag.value = defaultReviewedTag()
      initialized.value = true
      return
    }

    try {
      const parsed = JSON.parse(raw) as Partial<StoredPreferences>
      reviewOrder.value = parsed.reviewOrder ?? 'random'
      albumHotkeys.value = parsed.albumHotkeys ?? {}
      lastUsedAlbumId.value = parsed.lastUsedAlbumId ?? null
      albumFilter.value = parseAlbumFilter(parsed.albumFilter)
      reviewedTag.value = parseReviewedTag(parsed.reviewedTag)
    } catch (e) {
      console.error('Failed to parse preferences from localStorage', e)
    } finally {
      initialized.value = true
    }
  }

  function persist() {
    if (!initialized.value) return
    const payload: StoredPreferences = {
      reviewOrder: reviewOrder.value,
      albumHotkeys: albumHotkeys.value,
      lastUsedAlbumId: lastUsedAlbumId.value,
      albumFilter: albumFilter.value,
      reviewedTag: reviewedTag.value,
    }
    localStorage.setItem(storageKey.value, JSON.stringify(payload))
  }

  function setReviewOrder(order: ReviewOrder) {
    reviewOrder.value = order
  }

  function setHotkey(key: string, albumId: string) {
    albumHotkeys.value = {
      ...albumHotkeys.value,
      [key]: albumId,
    }
  }

  function clearHotkey(key: string) {
    const { [key]: _, ...rest } = albumHotkeys.value
    albumHotkeys.value = rest
  }

  function setLastUsedAlbumId(albumId: string | null) {
    lastUsedAlbumId.value = albumId
  }

  function setAlbumFilter(filter: AlbumFilter) {
    albumFilter.value = filter
  }

  function setReviewedTagEnabled(enabled: boolean) {
    reviewedTag.value = { ...reviewedTag.value, enabled }
  }

  // Empty names fall back to the default
  function setReviewedTagName(name: string) {
    reviewedTag.value = { ...reviewedTag.value, name: normalizeTagName(name) }
  }

  // Load on init and whenever user/server changes
  watch(storageKey, () => loadFromStorage(), { immediate: true })

  // Persist on changes
  watch(
    [reviewOrder, albumHotkeys, lastUsedAlbumId, albumFilter, reviewedTag, storageKey],
    () => persist(),
    { deep: true }
  )

  return {
    reviewOrder,
    albumHotkeys,
    lastUsedAlbumId,
    albumFilter,
    reviewedTag,
    setReviewOrder,
    setHotkey,
    clearHotkey,
    setLastUsedAlbumId,
    setAlbumFilter,
    setReviewedTagEnabled,
    setReviewedTagName,
  }
})
