export interface ImmichAsset {
  id: string
  deviceAssetId: string
  ownerId: string
  deviceId: string
  type: 'IMAGE' | 'VIDEO' | 'AUDIO' | 'OTHER'
  originalPath: string
  originalFileName: string
  originalMimeType?: string
  thumbhash?: string
  fileCreatedAt: string
  fileModifiedAt: string
  localDateTime: string
  updatedAt: string
  isFavorite: boolean
  isArchived: boolean
  isTrashed: boolean
  isOffline: boolean
  hasMetadata: boolean
  duration?: string | number | null
  exifInfo?: {
    city?: string
    country?: string
    dateTimeOriginal?: string
    description?: string
    exifImageHeight?: number
    exifImageWidth?: number
    make?: string
    model?: string
  }
}

export interface ImmichConfig {
  serverUrl: string
  apiKey: string
  userName?: string
  // 'env' = logged in via a VITE_USER_* entry, 'manual' = login form
  source?: 'env' | 'manual'
}

export interface DeleteAssetsRequest {
  ids: string[]
  force?: boolean
}

export interface DeleteAssetsResponse {
  count: number
}

export interface EnvUser {
  name: string
  apiKey: string
}

export interface EnvConfig {
  serverUrl: string
  users: EnvUser[]
}

export interface ImmichAlbum {
  id: string
  albumName: string
  assetCount?: number
  createdAt?: string
  updatedAt?: string
  albumThumbnailAssetId?: string
}

export interface AddAssetsToAlbumRequest {
  ids: string[]
}

export type AssetVisibility = 'archive' | 'timeline' | 'hidden' | 'locked'

// Structured search filter (Immich v3.2+); only the conditions this app sends.
// Mutually exclusive with the deprecated flat fields (visibility, type, order, page, ...).
export interface SearchFilter {
  visibility?: { eq: AssetVisibility }
  type?: { eq: 'IMAGE' | 'VIDEO' }
  isFavorite?: { eq: boolean }
  hasAlbums?: { eq: boolean }
  tagIds?: { none?: string[]; any?: string[]; all?: string[] }
}

export interface SearchOrder {
  field: 'fileCreatedAt' | 'localDateTime'
  direction: 'asc' | 'desc'
}

// POST /search/random (replaces GET /assets/random, which Immich v3 removed)
export interface RandomSearchRequest {
  size?: number
  type?: 'IMAGE' | 'VIDEO'
  visibility?: AssetVisibility
  isNotInAlbum?: boolean
  albumIds?: string[]
  filter?: SearchFilter
}

// POST /search/metadata (only the fields this app uses)
export interface MetadataSearchRequest {
  page?: number
  size?: number
  order?: 'asc' | 'desc'
  visibility?: AssetVisibility
  isNotInAlbum?: boolean
  albumIds?: string[]
  filter?: SearchFilter
  orderBy?: SearchOrder
  cursor?: string
}

export interface MetadataSearchResponse {
  assets?: {
    total?: number
    count?: number
    items?: ImmichAsset[]
    nextPage?: string | null
    // v3.2+, answers requests that use filter/orderBy/cursor
    nextCursor?: string | null
  }
}

// GET /server/version
export interface ServerVersion {
  major: number
  minor: number
  patch: number
}

// GET /tags, PUT /tags (only the fields this app uses)
export interface ImmichTag {
  id: string
  name: string
  // Full path, e.g. "parent/child"
  value: string
}

// PUT and DELETE /tags/{id}/assets
export interface BulkIdResponse {
  id: string
  success: boolean
  error?: 'duplicate' | 'no_permission' | 'not_found' | 'unknown' | 'validation'
}
