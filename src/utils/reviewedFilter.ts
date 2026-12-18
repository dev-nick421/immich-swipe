import type { SearchFilter, ServerVersion } from '@/types/immich'

// Nested (parent/child), so it can't clash with the user's own tags
export const DEFAULT_REVIEWED_TAG = 'immich-swipe/reviewed'

// The structured search filter ("filter" on /search/random and /search/metadata) exists since Immich v3.2
export function supportsStructuredFilter(version: ServerVersion | null): boolean {
  if (!version) return false
  return version.major > 3 || (version.major === 3 && version.minor >= 2)
}

/**
 * "Not reviewed": timeline assets with no review signal, i.e. not a favorite, in no album and
 * without the reviewed tag. Without a tag id (tag not created yet, or no tag.read permission)
 * the tag condition is left out.
 *
 * Keep this definition stable: other tools (e.g. a dashboard counting what's left to review)
 * can send the same filter to /search/metadata and get the same answer.
 */
export function unreviewedFilter(tagId: string | null): SearchFilter {
  const filter: SearchFilter = {
    visibility: { eq: 'timeline' },
    isFavorite: { eq: false },
    hasAlbums: { eq: false },
  }
  if (tagId) {
    filter.tagIds = { none: [tagId] }
  }
  return filter
}
