import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { getBenchmarks } from '@/lib/benchmarks'
import { computeInstagramScore, generateRecommendations, MetricValues } from '@/lib/scoring'
import { Business, Competitor, Snapshot } from '@/types'

interface AnalyzeRequestBody {
  business_id?: unknown
}

function errorResponse(status: number, message: string) {
  return NextResponse.json({ error: message }, { status })
}

const MIN_GROWTH_WINDOW_DAYS = 30

function daysBetween(earlier: string, later: string): number {
  const earlierMs = new Date(earlier).getTime()
  const laterMs = new Date(later).getTime()
  return (laterMs - earlierMs) / (1000 * 60 * 60 * 24)
}

export async function POST(request: Request) {
  // Step 1 — Validate request body
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return errorResponse(400, 'Request body must be valid JSON')
  }

  if (typeof raw !== 'object' || raw === null) {
    return errorResponse(400, 'Request body must be a JSON object with "business_id"')
  }

  const { business_id: businessId } = raw as AnalyzeRequestBody
  if (typeof businessId !== 'string' || !businessId.trim()) {
    return errorResponse(400, 'Request body must include a non-empty "business_id" string')
  }

  // Step 2 — Look up the business
  const { data: businessRow, error: businessError } = await supabase
    .from('businesses')
    .select('*')
    .eq('id', businessId)
    .maybeSingle()

  if (businessError) {
    return errorResponse(500, `Failed to look up business: ${businessError.message}`)
  }
  if (!businessRow) {
    return errorResponse(404, `No business found with id "${businessId}"`)
  }
  const business = businessRow as Business

  if (!business.instagram_handle) {
    return errorResponse(
      422,
      'No Instagram handle has been discovered for this business. Run /api/discover first.'
    )
  }

  // Step 3 — Look up competitors
  const { data: competitorRows, error: competitorsError } = await supabase
    .from('competitors')
    .select('*')
    .eq('business_id', businessId)

  if (competitorsError) {
    return errorResponse(500, `Failed to look up competitors: ${competitorsError.message}`)
  }
  const competitors = (competitorRows ?? []) as Competitor[]

  // Step 4 — Fetch the own account's latest snapshot
  const { data: latestOwnSnapshot, error: latestSnapshotError } = await supabase
    .from('snapshots')
    .select('*')
    .eq('account_handle', business.instagram_handle)
    .eq('account_type', 'own')
    .order('snapshot_date', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (latestSnapshotError) {
    return errorResponse(500, `Failed to look up own-account snapshot: ${latestSnapshotError.message}`)
  }
  if (!latestOwnSnapshot) {
    return errorResponse(422, 'No snapshot data found for this business. Run /api/scrape first.')
  }
  const latestSnapshot = latestOwnSnapshot as Snapshot

  // Step 5 — Determine whether follower growth rate is calculable
  const { data: earliestOwnSnapshot, error: earliestSnapshotError } = await supabase
    .from('snapshots')
    .select('snapshot_date, follower_count')
    .eq('account_handle', business.instagram_handle)
    .eq('account_type', 'own')
    .order('snapshot_date', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (earliestSnapshotError) {
    return errorResponse(500, `Failed to look up earliest own-account snapshot: ${earliestSnapshotError.message}`)
  }

  let growthRateValue: number | null = null
  let isGrowthRate = false

  const growthCalculable =
    earliestOwnSnapshot &&
    earliestOwnSnapshot.follower_count != null &&
    latestSnapshot.follower_count != null &&
    earliestOwnSnapshot.follower_count > 0 &&
    daysBetween(earliestOwnSnapshot.snapshot_date, latestSnapshot.snapshot_date) >= MIN_GROWTH_WINDOW_DAYS

  if (growthCalculable) {
    growthRateValue =
      (latestSnapshot.follower_count! - earliestOwnSnapshot.follower_count) / earliestOwnSnapshot.follower_count
    isGrowthRate = true
  } else {
    growthRateValue = latestSnapshot.avg_likes
    isGrowthRate = false
  }

  // Step 6 — Fetch competitor snapshots (one query, pick latest per handle in JS)
  const competitorHandles = competitors
    .map(c => c.instagram_handle)
    .filter((h): h is string => !!h)

  let competitorSnapshots: Snapshot[] = []
  if (competitorHandles.length > 0) {
    const { data: allCompetitorSnapshots, error: competitorSnapshotsError } = await supabase
      .from('snapshots')
      .select('*')
      .in('account_handle', competitorHandles)
      .eq('account_type', 'competitor')
      .order('snapshot_date', { ascending: false })

    if (competitorSnapshotsError) {
      return errorResponse(500, `Failed to look up competitor snapshots: ${competitorSnapshotsError.message}`)
    }

    const latestByHandle = new Map<string, Snapshot>()
    for (const snap of (allCompetitorSnapshots ?? []) as Snapshot[]) {
      if (!latestByHandle.has(snap.account_handle)) {
        latestByHandle.set(snap.account_handle, snap)
      }
    }
    competitorSnapshots = Array.from(latestByHandle.values())
  }
  // If competitorHandles is empty, competitorSnapshots stays [] — scoring
  // falls back to 100% absolute benchmarks and data_quality notes it below.

  // Step 7 — Build MetricValues objects and call scoring
  const ownMetrics: MetricValues = {
    engagement_rate: latestSnapshot.engagement_rate,
    posts_per_week: latestSnapshot.posts_per_week,
    reels_ratio: latestSnapshot.reels_ratio,
    follower_growth_or_avg_likes: growthRateValue,
    is_growth_rate: isGrowthRate,
  }

  // Competitors always use avg_likes for the growth slot, never a computed
  // growth rate. Computing real growth rates for competitors would mean
  // querying each competitor's full snapshot history individually (the >=30
  // day check from Step 5 applied per handle) — significant extra complexity
  // for a POC, and competitor growth trends are less critical to the
  // recommendation output than their current-state metrics.
  // TODO: revisit if competitor growth rate becomes a product requirement.
  const competitorMetrics: MetricValues[] = competitorSnapshots.map(snap => ({
    engagement_rate: snap.engagement_rate,
    posts_per_week: snap.posts_per_week,
    reels_ratio: snap.reels_ratio,
    follower_growth_or_avg_likes: snap.avg_likes,
    is_growth_rate: false,
  }))

  const config = getBenchmarks(business.category)
  const scoreResult = computeInstagramScore(ownMetrics, competitorMetrics, config)
  const recommendations = generateRecommendations(
    scoreResult.metrics,
    config,
    business.category,
    business.city,
    !isGrowthRate
  )

  // Step 8 — Write recommendations to Supabase
  // TODO: this delete-then-insert is not atomic. If the insert fails after
  // the delete, the business will have no recommendations until analyze is
  // re-run. For production, wrap this in a Postgres function called via RPC.
  const { error: deleteError } = await supabase
    .from('recommendations')
    .delete()
    .eq('business_id', businessId)

  if (deleteError) {
    return errorResponse(500, `Failed to clear existing recommendations: ${deleteError.message}`)
  }

  if (recommendations.length > 0) {
    const recommendationRows = recommendations.map(r => ({
      business_id: businessId,
      metric: r.metric,
      priority_score: r.priority_score,
      recommendation_text: r.recommendation_text,
      actual_value: r.actual_value,
      benchmark_value: r.benchmark_value,
    }))

    const { error: insertError } = await supabase
      .from('recommendations')
      .insert(recommendationRows)

    if (insertError) {
      return errorResponse(500, `Failed to write recommendations: ${insertError.message}`)
    }
  }

  // Step 9 — Return response
  const responseBody = {
    business_id: businessId,
    analyzed_at: new Date().toISOString(),
    instagram_score: scoreResult.total,
    metrics: scoreResult.metrics.map(m => ({
      metric: m.metric,
      actual: m.actual,
      industry_benchmark: m.industry_benchmark,
      local_benchmark: m.local_benchmark,
      effective_benchmark: m.effective_benchmark,
      relative_score: m.relative_score,
      absolute_score: m.absolute_score,
      hybrid_score: m.hybrid_score,
      weight: m.weight,
      weighted_contribution: m.weighted_contribution,
      gap: m.gap,
      priority: m.priority,
    })),
    recommendations,
    data_quality: {
      own_snapshot_date: latestSnapshot.snapshot_date,
      competitor_snapshots_used: competitorSnapshots.length,
      metrics_excluded: scoreResult.metrics_excluded,
      growth_rate_substituted: scoreResult.growth_rate_substituted,
      relative_scoring_available: competitorSnapshots.length > 0,
    },
  }

  return NextResponse.json(responseBody, { status: 200 })
}
