export type AccountType = 'own' | 'competitor'

export interface Business {
  id: string
  name: string
  category: string
  city: string
  instagram_handle: string | null
  created_at: string
}

export interface Competitor {
  id: string
  business_id: string
  place_id: string
  name: string
  instagram_handle: string | null
  price_level: number | null
  cuisine_type: string | null
  discovered_at: string
}

export interface Snapshot {
  id: string
  account_handle: string
  account_type: AccountType
  snapshot_date: string
  follower_count: number | null
  posts_per_week: number | null
  reels_ratio: number | null
  avg_likes: number | null
  avg_comments: number | null
  engagement_rate: number | null
  created_at: string
}

export interface Recommendation {
  id: string
  business_id: string
  generated_at: string
  metric: string
  priority_score: number | null
  recommendation_text: string | null
  actual_value: number | null
  benchmark_value: number | null
}

// Shape returned by /api/discover
export interface DiscoverResponse {
  business: Business
  competitors: Competitor[]
  filtered_count: number
  raw_count: number
  warning?: string
}

// A single raw result from Google Places API before filtering
export interface PlacesResult {
  id: string
  displayName: { text: string }
  primaryType?: string
  types?: string[]
  priceLevel?: number
  userRatingCount?: number
  rating?: number
  websiteUri?: string
  servesBreakfast?: boolean
  servesLunch?: boolean
  servesDinner?: boolean
  servesBrunch?: boolean
  servesCocktails?: boolean
  servesCoffee?: boolean
  servesTakeout?: boolean
  servesVegetarianFood?: boolean
}
