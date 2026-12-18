<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useUiStore } from '@/stores/ui'
import { useAuthStore } from '@/stores/auth'
import { usePreferencesStore } from '@/stores/preferences'
import { useReviewedStore } from '@/stores/reviewed'
import type { AlbumFilter } from '@/stores/preferences'
import type { ImmichAlbum } from '@/types/immich'
import BottomSheet from '@/components/BottomSheet.vue'
import SegmentedControl from '@/components/SegmentedControl.vue'

const props = defineProps<{
  open: boolean
  albums: ImmichAlbum[]
  albumsLoading: boolean
  albumsError: string | null
  // Immich v3.2+: the "Not reviewed" filter needs the structured search filter
  supportsReviewedFilter: boolean
  taggingKept: boolean
}>()

const emit = defineEmits<{
  close: []
  reset: []
  logout: []
  loadAlbums: []
  tagKept: []
}>()

const uiStore = useUiStore()
const authStore = useAuthStore()
const preferencesStore = usePreferencesStore()
const reviewedStore = useReviewedStore()

const orderOptions = [
  { value: 'random' as const, label: 'Random' },
  { value: 'chronological' as const, label: 'Oldest' },
  { value: 'chronological-desc' as const, label: 'Newest' },
]
const filterOptions = computed(() => [
  { value: 'all' as const, label: 'All' },
  // Hidden on older servers, unless it is already selected (e.g. via ?filter=not-reviewed)
  ...(props.supportsReviewedFilter || filterMode.value === 'not-reviewed'
    ? [{ value: 'not-reviewed' as const, label: 'Not reviewed' }]
    : []),
  { value: 'not-in-album' as const, label: 'No album' },
  { value: 'album' as const, label: 'In album' },
])
const themeOptions = [
  { value: 'light' as const, label: 'Light' },
  { value: 'dark' as const, label: 'Dark' },
]

const theme = computed({
  get: () => (uiStore.isDarkMode ? 'dark' : 'light'),
  set: (value) => {
    if ((value === 'dark') !== uiStore.isDarkMode) uiStore.toggleDarkMode()
  },
})

// Album filter (#20): "In album" only applies once an album is picked
const filterMode = ref<AlbumFilter['type']>(preferencesStore.albumFilter.type)
watch(
  () => props.open,
  (open) => {
    if (!open) return
    filterMode.value = preferencesStore.albumFilter.type
    if (filterMode.value === 'album') emit('loadAlbums')
  }
)

function setFilterMode(mode: AlbumFilter['type']) {
  filterMode.value = mode
  if (mode === 'album') {
    emit('loadAlbums')
  } else {
    preferencesStore.setAlbumFilter({ type: mode })
  }
}

const selectedAlbumId = computed(() => {
  const filter = preferencesStore.albumFilter
  return filter.type === 'album' ? filter.albumId : ''
})
const selectedAlbumMissing = computed(
  () => selectedAlbumId.value !== '' && !props.albums.some((album) => album.id === selectedAlbumId.value)
)
const selectedAlbumName = computed(() => {
  const filter = preferencesStore.albumFilter
  return filter.type === 'album' ? filter.albumName : ''
})

function selectAlbum(albumId: string) {
  const album = props.albums.find((item) => item.id === albumId)
  if (album) {
    preferencesStore.setAlbumFilter({ type: 'album', albumId: album.id, albumName: album.albumName })
  }
}

const filterDescription = computed(() => {
  if (filterMode.value === 'not-reviewed') {
    if (!props.supportsReviewedFilter) return 'Needs Immich v3.2 or newer. Showing your whole library.'
    return `Not a favorite, in no album and not tagged “${preferencesStore.reviewedTag.name}”`
  }
  if (filterMode.value === 'not-in-album') return 'Only photos that are in no album'
  if (filterMode.value === 'album') return 'Only photos from one album'
  return 'Your whole library'
})

// Reviewed tag: keep, favorite and add to album also tag the photo in Immich
const keptOnDevice = computed(() => reviewedStore.keptIds().length)

function setReviewedTagName(event: Event) {
  const input = event.target as HTMLInputElement
  preferencesStore.setReviewedTagName(input.value)
  input.value = preferencesStore.reviewedTag.name
}

function showTutorial() {
  emit('close')
  uiStore.openTutorial()
}

const isSwitchUser = computed(() => authStore.hasEnvConfig && !authStore.hasSingleEnvUser)
const serverHost = computed(() => {
  try {
    return new URL(authStore.immichBaseUrl).host
  } catch {
    return authStore.immichBaseUrl
  }
})
</script>

<template>
  <BottomSheet :open="open" title="Settings" @close="emit('close')">
    <div class="-mx-5 flex-1 space-y-6 overflow-y-auto px-5 pb-1">
      <section>
        <h3 class="mb-2 text-sm font-medium text-muted">Order</h3>
        <SegmentedControl
          label="Review order"
          :options="orderOptions"
          :model-value="preferencesStore.reviewOrder"
          @update:model-value="preferencesStore.setReviewOrder"
        />
      </section>

      <section>
        <h3 class="mb-2 text-sm font-medium text-muted">Photos</h3>
        <SegmentedControl
          label="Album filter"
          :options="filterOptions"
          :model-value="filterMode"
          @update:model-value="setFilterMode"
        />
        <div v-if="filterMode === 'album'" class="mt-2">
          <p v-if="albumsError" class="rounded-xl bg-delete/10 px-4 py-3 text-sm text-delete">{{ albumsError }}</p>
          <select
            v-else
            aria-label="Album"
            class="h-11 w-full rounded-xl border border-transparent bg-field px-3 text-fg focus:border-fg/20 focus:outline-none focus:ring-4 focus:ring-fg/10"
            :value="selectedAlbumId"
            :disabled="albumsLoading && albums.length === 0"
            @change="selectAlbum(($event.target as HTMLSelectElement).value)"
          >
            <option value="" disabled>{{ albumsLoading ? 'Loading albums…' : 'Choose an album…' }}</option>
            <option v-if="selectedAlbumMissing" :value="selectedAlbumId">{{ selectedAlbumName }}</option>
            <option v-for="album in albums" :key="album.id" :value="album.id">{{ album.albumName }}</option>
          </select>
        </div>
        <p class="mt-2 text-sm text-muted">{{ filterDescription }}</p>
      </section>

      <button
        type="button"
        role="switch"
        :aria-checked="uiStore.skipVideos"
        class="flex w-full items-center justify-between gap-4 rounded-2xl bg-field px-4 py-3 text-left"
        @click="uiStore.toggleSkipVideos()"
      >
        <span>
          <span class="block font-medium">Skip videos</span>
          <span class="block text-sm text-muted">Only show photos</span>
        </span>
        <span
          class="relative h-7 w-12 shrink-0 rounded-full transition-colors"
          :class="uiStore.skipVideos ? 'bg-primary' : 'bg-field-strong'"
        >
          <span
            class="absolute top-0.5 size-6 rounded-full shadow transition-all"
            :class="uiStore.skipVideos ? 'left-[1.375rem] bg-primary-fg' : 'left-0.5 bg-white'"
          />
        </span>
      </button>

      <section class="rounded-2xl bg-field">
        <button
          type="button"
          role="switch"
          :aria-checked="preferencesStore.reviewedTag.enabled"
          class="flex w-full items-center justify-between gap-4 px-4 py-3 text-left"
          @click="preferencesStore.setReviewedTagEnabled(!preferencesStore.reviewedTag.enabled)"
        >
          <span>
            <span class="block font-medium">Mark reviewed photos with an Immich tag</span>
            <span class="block text-sm text-muted">Keep, favorite and add to album also add a tag. On your other devices, the “Not reviewed” filter (Immich v3.2+) then skips these photos</span>
          </span>
          <span
            class="relative h-7 w-12 shrink-0 rounded-full transition-colors"
            :class="preferencesStore.reviewedTag.enabled ? 'bg-primary' : 'bg-field-strong'"
          >
            <span
              class="absolute top-0.5 size-6 rounded-full shadow transition-all"
              :class="preferencesStore.reviewedTag.enabled ? 'left-[1.375rem] bg-primary-fg' : 'left-0.5 bg-white'"
            />
          </span>
        </button>
        <div v-if="preferencesStore.reviewedTag.enabled" class="space-y-3 border-t border-line px-4 py-3">
          <label class="flex items-center justify-between gap-4 text-sm">
            <span class="font-medium">Tag name</span>
            <input
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              class="h-9 w-48 rounded-lg border border-transparent bg-raised px-3 text-fg focus:border-fg/20 focus:outline-none focus:ring-4 focus:ring-fg/10 dark:bg-field-strong"
              :value="preferencesStore.reviewedTag.name"
              @change="setReviewedTagName"
              @keydown.enter="($event.target as HTMLInputElement).blur()"
            />
          </label>
          <div v-if="keptOnDevice > 0" class="flex items-center justify-between gap-4">
            <span class="text-sm text-muted">Tag the {{ keptOnDevice }} photos already kept in this browser</span>
            <button
              type="button"
              class="shrink-0 rounded-full bg-raised px-3 py-1.5 text-sm font-medium transition-colors hover:bg-field-strong disabled:opacity-50 dark:bg-field-strong"
              :disabled="taggingKept"
              @click="emit('tagKept')"
            >
              {{ taggingKept ? 'Tagging…' : 'Tag them' }}
            </button>
          </div>
          <p class="text-xs text-muted">Tags belong to your Immich account: other users don’t see them, and you can only tag your own photos. The API key needs the tag.read, tag.create and tag.asset permissions; without them, reviews are only saved in this browser.</p>
        </div>
      </section>

      <section>
        <h3 class="mb-2 text-sm font-medium text-muted">Appearance</h3>
        <SegmentedControl v-model="theme" label="Appearance" :options="themeOptions" />
      </section>

      <section>
        <h3 class="mb-2 text-sm font-medium text-muted">Review history</h3>
        <div class="flex items-center justify-between gap-4 rounded-2xl bg-field px-4 py-3">
          <span class="flex items-center gap-4 text-sm tabular-nums">
            <span class="flex items-center gap-1.5">
              <span class="size-2 rounded-full bg-keep" />
              {{ uiStore.keptCount }} kept
            </span>
            <span class="flex items-center gap-1.5">
              <span class="size-2 rounded-full bg-delete" />
              {{ uiStore.deletedCount }} deleted
            </span>
          </span>
          <button
            type="button"
            class="rounded-full px-3 py-1.5 text-sm font-medium text-delete transition-colors hover:bg-delete/10"
            @click="emit('reset')"
          >
            Reset
          </button>
        </div>
      </section>

      <button
        type="button"
        class="flex w-full items-center justify-between rounded-2xl bg-field px-4 py-3 text-left font-medium transition-colors hover:bg-field-strong"
        @click="showTutorial"
      >
        How it works
        <svg class="size-5 text-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 5l7 7-7 7" />
        </svg>
      </button>

      <section class="flex items-center justify-between gap-4 border-t border-line pt-5">
        <div class="min-w-0">
          <p class="truncate font-medium">{{ authStore.currentUserName || 'Signed in' }}</p>
          <p class="truncate text-sm text-muted">{{ serverHost }}</p>
        </div>
        <button
          type="button"
          class="shrink-0 rounded-full bg-field px-4 py-2 text-sm font-medium transition-colors hover:bg-field-strong"
          @click="emit('logout')"
        >
          {{ isSwitchUser ? 'Switch user' : 'Log out' }}
        </button>
      </section>
    </div>
  </BottomSheet>
</template>
