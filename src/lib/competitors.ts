import { PlacesResult } from '@/types'
import cuisineAdjacencyConfig from './cuisine-adjacency-config.json'

interface CuisineAdjacencyConfig {
  cuisine_families: Record<string, string[]>
  cuisine_family_adjacency: Record<string, string[]>
  type_to_cuisine_family: Record<string, string>
  venue_format_by_type: Record<string, string>
  dietary_tag_by_type: Record<string, string>
  unassigned_types_needing_triage: string[]
}

const config = cuisineAdjacencyConfig as CuisineAdjacencyConfig
const TYPE_TO_CUISINE_FAMILY = config.type_to_cuisine_family
const CUISINE_FAMILY_ADJACENCY = config.cuisine_family_adjacency

// Cuisine adjacency — hard filter.
// Replaces the flat ADJACENT_TYPES lookup table from the instructions doc with the
// family-based config in cuisine-adjacency-config.json (all 166 current Table A
// "Food and Drink" types grouped into 22 cuisine families, plus family-to-family
// adjacency). Per design doc §3: a match survives if target and candidate share a
// cuisine family, or the families appear in each other's adjacency list. Config is
// marked first-pass in its own `_meta` block — needs a human sanity-check pass on
// the adjacency pairs before production use.
export function isAdjacentType(targetPrimaryType: string, candidatePrimaryType: string): boolean {
  const targetFamily = TYPE_TO_CUISINE_FAMILY[targetPrimaryType]
  const candidateFamily = TYPE_TO_CUISINE_FAMILY[candidatePrimaryType]

  // Neither side carries cuisine signal (falls under venue_format_by_type instead,
  // e.g. "restaurant", "diner", "bar_and_grill") — per design doc §3, skip the
  // cuisine hard filter entirely and rely on price tier + service style instead.
  if (!targetFamily || !candidateFamily) return true

  if (targetFamily === candidateFamily) return true

  const adjacentToTarget = CUISINE_FAMILY_ADJACENCY[targetFamily] ?? []
  const adjacentToCandidate = CUISINE_FAMILY_ADJACENCY[candidateFamily] ?? []

  return adjacentToTarget.includes(candidateFamily) || adjacentToCandidate.includes(targetFamily)
}

export function computeSimilarityScore(
  target: PlacesResult,
  candidate: PlacesResult
): number {
  let score = 0

  // Price tier proximity (soft filter — max 3 points)
  if (target.priceLevel != null && candidate.priceLevel != null) {
    const priceDiff = Math.abs(target.priceLevel - candidate.priceLevel)
    if (priceDiff === 0) score += 3
    else if (priceDiff === 1) score += 2
    else if (priceDiff === 2) score += 1
    // diff of 3+ adds nothing
  }

  // Service style overlap (soft filter — 1 point per matching boolean)
  const serviceFields = [
    'servesBreakfast', 'servesLunch', 'servesDinner', 'servesBrunch',
    'servesCocktails', 'servesCoffee', 'servesTakeout', 'servesVegetarianFood'
  ] as const

  for (const field of serviceFields) {
    if (target[field] === true && candidate[field] === true) score += 1
  }

  return score
}

export function filterAndRankCompetitors(
  targetBusiness: PlacesResult,
  candidates: PlacesResult[]
): PlacesResult[] {
  const MIN_REVIEWS = 5
  const TARGET_COUNT = 10
  const MIN_COUNT = 5

  const targetPrimaryType = targetBusiness.primaryType ?? ''

  // Step 1: Hard filter — cuisine adjacency + minimum review count
  const filtered = candidates.filter(c => {
    const hasEnoughReviews = (c.userRatingCount ?? 0) >= MIN_REVIEWS
    const cuisineMatch = isAdjacentType(targetPrimaryType, c.primaryType ?? '')
    return hasEnoughReviews && cuisineMatch
  })

  // Step 2: If hard filter is too aggressive, relax cuisine adjacency one level
  // (fall back to any restaurant-category type rather than strict adjacency)
  // TODO: implement relaxed adjacency — for now, just use the hard-filtered set
  // and flag to the developer that the competitor set is thin. Design doc §3
  // suggests widening one tier outward (e.g. family -> venue_format) rather than
  // falling back to unfiltered results; left as a TODO per the instructions doc's
  // explicit deferral of this decision.
  if (filtered.length < MIN_COUNT) {
    console.warn(
      `Competitor set is thin (${filtered.length} after filtering). ` +
      `Consider relaxing adjacency rules for primaryType "${targetBusiness.primaryType}"`
    )
  }

  // Step 3: Rank survivors by similarity score
  const ranked = filtered
    .map(c => ({ place: c, score: computeSimilarityScore(targetBusiness, c) }))
    .sort((a, b) => b.score - a.score)
    .map(r => r.place)

  // Step 4: Return top TARGET_COUNT
  return ranked.slice(0, TARGET_COUNT)
}
