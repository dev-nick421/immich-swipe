import type { AlbumFilter } from '@/stores/preferences'

// `?filter=not-reviewed` (or `not-in-album`, `all`) opens the app with that filter, e.g. from a
// dashboard link. The parameter is read once at startup, before the router may redirect to the
// login or user selection (which drops the query), and applied when the review screen opens.

const STORAGE_KEY = 'immich-swipe-url-filter'
const URL_FILTERS = ['not-reviewed', 'not-in-album', 'all'] as const
type UrlFilter = (typeof URL_FILTERS)[number]

let pending: UrlFilter | null = null

function isUrlFilter(value: unknown): value is UrlFilter {
  return typeof value === 'string' && (URL_FILTERS as readonly string[]).includes(value)
}

// Call once before the router is created; removes the parameter from the address bar
export function captureUrlFilter(location: Location = window.location): void {
  const url = new URL(location.href)
  const value = url.searchParams.get('filter')
  if (value === null) return

  url.searchParams.delete('filter')
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  if (!isUrlFilter(value)) {
    console.warn(`Ignoring unknown filter "${value}" in the URL`)
    return
  }
  pending = value
  try {
    sessionStorage.setItem(STORAGE_KEY, value)
  } catch {
    // Storage blocked: the module variable still covers redirects within this page load
  }
}

// The captured filter, once; null if the URL had none
export function consumeUrlFilter(): AlbumFilter | null {
  let value: unknown = pending
  try {
    value ??= sessionStorage.getItem(STORAGE_KEY)
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
  pending = null
  return isUrlFilter(value) ? { type: value } : null
}
