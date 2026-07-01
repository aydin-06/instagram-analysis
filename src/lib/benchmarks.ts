export interface BenchmarkRange {
  low: number
  high: number
  midpoint: number
  source: string
  last_validated: string // YYYY-MM-DD, re-validate quarterly
}

export interface CategoryBenchmarks {
  engagement_rate: BenchmarkRange
  posts_per_week: BenchmarkRange
  reels_ratio: BenchmarkRange   // % of posts that are Reels
}

export interface MetricWeights {
  engagement_rate: number
  post_frequency: number
  reels_ratio: number
  follower_growth: number
}

export interface MetricEffort {
  post_frequency: number
  reels_ratio: number
  engagement_rate: number
  follower_growth: number
}

export interface CategoryConfig {
  benchmarks: CategoryBenchmarks
  weights: MetricWeights
  effort: MetricEffort
}

export const CATEGORY_CONFIG: Record<string, CategoryConfig> = {
  restaurant: {
    benchmarks: {
      engagement_rate: {
        low: 2.0,
        high: 3.5,
        midpoint: 2.75,
        source: "Rival IQ Food & Beverage Industry Report 2025",
        last_validated: "2026-01-01"
      },
      posts_per_week: {
        low: 4.0,
        high: 5.0,
        midpoint: 4.5,
        source: "Later Social Media Benchmark Report 2025",
        last_validated: "2026-01-01"
      },
      reels_ratio: {
        low: 0.40,
        high: 0.60,
        midpoint: 0.50,
        source: "Meta for Business Creator Playbook 2025",
        last_validated: "2026-01-01"
      }
    },
    weights: {
      engagement_rate: 0.20,
      post_frequency: 0.15,
      reels_ratio: 0.10,
      follower_growth: 0.10
    },
    effort: {
      post_frequency: 2,
      reels_ratio: 3,
      engagement_rate: 4,
      follower_growth: 5
    }
  }
  // Additional categories (cafe, bar, etc.) added here as the product expands
}

export function getBenchmarks(category: string): CategoryConfig {
  const config = CATEGORY_CONFIG[category.toLowerCase()]
  if (!config) {
    // Fall back to restaurant as default rather than crashing
    // TODO: expand category list before going live with non-restaurant businesses
    console.warn(`No benchmark config for category "${category}", falling back to restaurant`)
    return CATEGORY_CONFIG.restaurant
  }
  return config
}
