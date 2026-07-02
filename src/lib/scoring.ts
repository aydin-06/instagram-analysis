// Scoring and recommendation engine — pure functions only. No Supabase calls,
// no external API calls, no side effects. The /api/analyze route calls these
// functions; this file has no knowledge the route exists.
// See instagram-analysis-system-design.md §4 (benchmarks) and §5 (gap-based
// recommendation priority) for the full spec.

import { CategoryConfig } from '@/lib/benchmarks'

export interface MetricValues {
  engagement_rate: number | null
  posts_per_week: number | null
  reels_ratio: number | null
  // follower_growth and avg_likes are handled as a single slot: if growth_rate
  // is available (>= 30 days of snapshots), it fills the follower_growth
  // metric. If not, avg_likes_per_post fills it instead. The slot always has
  // the same weight regardless of which value fills it.
  follower_growth_or_avg_likes: number | null
  is_growth_rate: boolean // true = follower_growth, false = avg_likes substitute
}

export interface MetricScore {
  metric: string // 'engagement_rate' | 'posts_per_week' | 'reels_ratio' | 'follower_growth'
  actual: number | null // the business's own value (null = excluded from scoring)
  industry_benchmark: number // midpoint from CategoryConfig
  local_benchmark: number | null // 75th percentile of competitor set (null if no competitor data)
  effective_benchmark: number // which benchmark was used: local if available, industry if not
  relative_score: number // 0-1 percentile rank vs competitor set
  absolute_score: number // 0-1 vs industry benchmark
  hybrid_score: number // (relative x 0.6) + (absolute x 0.4)
  weight: number // original weight from CategoryConfig, before redistribution
  weighted_contribution: number // hybrid_score x redistributed weight (feeds the total)
  gap: number // 0-1 normalized gap vs effective_benchmark
  effort: number // from CategoryConfig
  priority: number // (weight x gap) / effort - recommendation sort key
}

export interface InstagramScoreResult {
  total: number // 0-100 weighted sum of hybrid scores
  metrics: MetricScore[] // one entry per metric, including null/excluded ones
  metrics_excluded: string[] // metric names that were null and excluded from the total
  growth_rate_substituted: boolean // true if avg_likes was used in the growth slot
}

export interface RecommendationOutput {
  metric: string
  priority_score: number
  recommendation_text: string
  actual_value: number | null
  benchmark_value: number // the effective benchmark used for the recommendation text
}

type MetricKey = 'engagement_rate' | 'posts_per_week' | 'reels_ratio' | 'follower_growth'

interface MetricSlotDef {
  metric: MetricKey
  weightKey: keyof CategoryConfig['weights']
  effortKey: keyof CategoryConfig['effort']
  benchmarkKey?: keyof CategoryConfig['benchmarks'] // absent for follower_growth — see MISSING_INDUSTRY_BENCHMARK below
  // CategoryBenchmarks.engagement_rate.midpoint is stored as a percentage
  // POINT (e.g. 2.75, meaning "2.75%" — see the source citations in
  // benchmarks.ts), but snapshots.engagement_rate is stored as a FRACTION
  // (e.g. 0.015, from (likes+comments)/followers in the scrape route's
  // deriveEngagementRate). Comparing them directly is off by a factor of 100 —
  // confirmed via a live test where a real ~1.5% engagement rate scored
  // absolute_score: 0.0055 against the raw 2.75 benchmark. benchmarkMathScale
  // converts the config value into the same fraction scale as `actual` for
  // internal math (absoluteScore, and effective_benchmark when there's no
  // local competitor data to fall back on); the unconverted value is still
  // what's returned in industry_benchmark and used in recommendation text,
  // since the templates format it with a literal "%" suffix.
  // TODO: flag to developer — consider standardizing benchmarks.ts to store
  // engagement_rate as a fraction (0.02–0.035) to remove this conversion.
  benchmarkMathScale?: number
}

const METRIC_SLOTS: MetricSlotDef[] = [
  { metric: 'engagement_rate', weightKey: 'engagement_rate', effortKey: 'engagement_rate', benchmarkKey: 'engagement_rate', benchmarkMathScale: 0.01 },
  { metric: 'posts_per_week', weightKey: 'post_frequency', effortKey: 'post_frequency', benchmarkKey: 'posts_per_week' },
  { metric: 'reels_ratio', weightKey: 'reels_ratio', effortKey: 'reels_ratio', benchmarkKey: 'reels_ratio' },
  { metric: 'follower_growth', weightKey: 'follower_growth', effortKey: 'follower_growth' },
]

// CategoryBenchmarks (src/lib/benchmarks.ts) only defines industry figures for
// engagement_rate, posts_per_week, and reels_ratio — there is no industry
// benchmark for follower_growth/avg_likes. The design doc's formula calls for
// an industry_benchmark on every metric slot to compute absolute_score and as
// an effective_benchmark fallback. Using 0 here so the route never crashes:
// absoluteScore(actual, 0) is defined below to return 0, and effective_benchmark
// falls back to local_benchmark whenever competitor avg_likes data exists
// (the common case — the route always populates competitor
// follower_growth_or_avg_likes with avg_likes). Flagged to developer:
// benchmarks.ts needs an industry figure added for follower_growth (or the
// avg_likes substitute) to CategoryBenchmarks.
const MISSING_INDUSTRY_BENCHMARK = 0

const TIE_BREAK_ORDER: MetricKey[] = ['engagement_rate', 'posts_per_week', 'reels_ratio', 'follower_growth']

function getMetricValue(values: MetricValues, metric: MetricKey): number | null {
  switch (metric) {
    case 'engagement_rate': return values.engagement_rate
    case 'posts_per_week': return values.posts_per_week
    case 'reels_ratio': return values.reels_ratio
    case 'follower_growth': return values.follower_growth_or_avg_likes
  }
}

export function percentile75(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.max(0, Math.ceil(sorted.length * 0.75) - 1)
  return sorted[index]
}

export function percentileRank(value: number, allValues: (number | null)[]): number {
  const nonNull = allValues.filter((v): v is number => v != null)
  if (nonNull.length === 0) return 0.5
  const countLessOrEqual = nonNull.filter(v => v <= value).length
  return countLessOrEqual / nonNull.length
}

export function absoluteScore(actual: number, benchmark: number): number {
  if (benchmark === 0) return 0
  return Math.min(1, actual / benchmark)
}

export function computeInstagramScore(
  own: MetricValues,
  competitorValues: MetricValues[],
  config: CategoryConfig
): InstagramScoreResult {
  const scores: MetricScore[] = []
  const excluded: string[] = []

  for (const slot of METRIC_SLOTS) {
    const actual = getMetricValue(own, slot.metric)
    const weight = config.weights[slot.weightKey]
    const effort = config.effort[slot.effortKey]
    const industryBenchmark = slot.benchmarkKey
      ? config.benchmarks[slot.benchmarkKey].midpoint
      : MISSING_INDUSTRY_BENCHMARK

    if (actual == null) {
      excluded.push(slot.metric)
      scores.push({
        metric: slot.metric,
        actual: null,
        industry_benchmark: industryBenchmark,
        local_benchmark: null,
        effective_benchmark: industryBenchmark,
        relative_score: 0,
        absolute_score: 0,
        hybrid_score: 0,
        weight,
        weighted_contribution: 0,
        gap: 0,
        effort,
        priority: 0,
      })
      continue
    }

    // Competitors only ever supply avg_likes for the follower_growth slot,
    // never a real growth rate (see Step 7 in the /api/analyze route). When
    // this business's own value IS a real growth rate (>=30 days of
    // snapshots), comparing it against competitor avg_likes counts isn't a
    // scale conversion like the engagement_rate fix above — it's two
    // different metrics, confirmed via a live test that produced a nonsense
    // "gap: 0.999" and a recommendation claiming a >10,000% growth rate.
    // Treating competitor data as unavailable for this slot in that case;
    // local_benchmark and relative_score fall back to the same "no data"
    // handling used everywhere else in this file (null / 0.5 neutral).
    // Note this still leaves a real gap: industry_benchmark is also missing
    // for follower_growth (MISSING_INDUSTRY_BENCHMARK above), so once growth
    // rate becomes calculable this metric has no usable benchmark at all
    // under the current config — flagged to developer, not silently
    // papered over further.
    const competitorComparisonValid = slot.metric !== 'follower_growth' || !own.is_growth_rate
    const competitorRawValues = competitorComparisonValid
      ? competitorValues.map(c => getMetricValue(c, slot.metric))
      : []
    const competitorNonNull = competitorRawValues.filter((v): v is number => v != null)
    const localBenchmark = competitorNonNull.length > 0 ? percentile75(competitorNonNull) : null
    const industryBenchmarkForMath = industryBenchmark * (slot.benchmarkMathScale ?? 1)
    const effectiveBenchmark = localBenchmark ?? industryBenchmarkForMath

    const relativeScore = competitorComparisonValid
      ? percentileRank(actual, [actual, ...competitorRawValues])
      : 0.5
    const absoluteScoreValue = absoluteScore(actual, industryBenchmarkForMath)
    const hybridScore = relativeScore * 0.6 + absoluteScoreValue * 0.4
    const gap = effectiveBenchmark === 0 ? 0 : Math.max(0, (effectiveBenchmark - actual) / effectiveBenchmark)
    const priority = effort === 0 ? 0 : (weight * gap) / effort

    scores.push({
      metric: slot.metric,
      actual,
      industry_benchmark: industryBenchmark,
      local_benchmark: localBenchmark,
      effective_benchmark: effectiveBenchmark,
      relative_score: relativeScore,
      absolute_score: absoluteScoreValue,
      hybrid_score: hybridScore,
      weight,
      weighted_contribution: 0, // filled in below, after weight redistribution
      gap,
      effort,
      priority,
    })
  }

  // Redistribute weights across non-excluded metrics so the available metrics'
  // redistributed weights always sum to 1 — this applies even when nothing is
  // excluded, since the raw config weights (0.20/0.15/0.10/0.10) sum to 0.55,
  // not 1.0 (they're a subset of the overall marketing score's weights per the
  // design doc). Instagram sub-score is self-contained: it's always computed
  // relative to just these four metrics.
  const availableWeightSum = scores
    .filter(s => s.actual != null)
    .reduce((sum, s) => sum + s.weight, 0)

  let total = 0
  for (const score of scores) {
    if (score.actual == null) continue
    const redistributedWeight = availableWeightSum === 0 ? 0 : score.weight / availableWeightSum
    score.weighted_contribution = score.hybrid_score * redistributedWeight
    total += score.weighted_contribution
  }

  return {
    total: Math.round(total * 1000) / 10,
    metrics: scores,
    metrics_excluded: excluded,
    growth_rate_substituted: !own.is_growth_rate,
  }
}

function fmt(value: number | null): string {
  if (value == null) return 'N/A'
  return value.toFixed(1)
}

function pct(value: number | null): string {
  if (value == null) return 'N/A'
  return `${(value * 100).toFixed(1)}%`
}

// engagement_rate is a mixed-scale metric: m.actual and m.local_benchmark are
// fractions (from snapshots.engagement_rate, e.g. 0.015), but
// m.industry_benchmark is already a percentage point (from
// benchmarks.ts, e.g. 2.75 meaning "2.75%") — see the benchmarkMathScale
// comment on METRIC_SLOTS above for the same issue on the scoring-math side.
// The instructions' original template applied fmt()...% uniformly to all
// three, which rendered "0.0%" for real engagement rates — using pct() (which
// multiplies by 100) for the fraction-scaled values, plain fmt() for the
// already-percentage industry figure.
const RECOMMENDATION_TEMPLATES: Record<string, (m: MetricScore, category: string, city: string, isSubstituted: boolean) => string> = {
  engagement_rate: (m, category, city) =>
    `Your engagement rate is ${pct(m.actual)}, ` +
    (m.local_benchmark
      ? `below the ${pct(m.local_benchmark)} average for comparable ${category} businesses in ${city}. `
      : `below the industry benchmark of ${fmt(m.industry_benchmark)}% for ${category} businesses. `) +
    `Focus on posting content that invites responses — questions, polls, and behind-the-scenes content typically drive higher engagement than product-only posts.`,

  posts_per_week: (m, category, city) =>
    `You're posting ${fmt(m.actual)} times per week. ` +
    (m.local_benchmark
      ? `Top-performing ${category} businesses in ${city} post ${fmt(m.local_benchmark)} times per week. `
      : `The industry benchmark for ${category} businesses is ${fmt(m.industry_benchmark)} posts per week. `) +
    `Aim for ${fmt(m.effective_benchmark)} posts per week to stay competitive in your local feed.`,

  reels_ratio: (m, category, city) =>
    `Only ${pct(m.actual)} of your posts are Reels. ` +
    (m.local_benchmark
      ? `Comparable ${category} businesses in ${city} use Reels for ${pct(m.local_benchmark)} of their content. `
      : `Industry benchmarks suggest ${pct(m.industry_benchmark)} of posts should be Reels. `) +
    `Reels reach 2–3× more accounts than standard photo posts — shifting your content mix is one of the highest-leverage changes you can make.`,

  follower_growth: (m, category, city, isSubstituted) =>
    isSubstituted
      ? `You're averaging ${fmt(m.actual)} likes per post. ` +
        (m.local_benchmark
          ? `Similar ${category} businesses in ${city} average ${fmt(m.local_benchmark)} likes. `
          : ``) +
        `(Follower growth rate will be available after 30 days of tracking.)`
      : `Your follower count grew ${pct(m.actual)} over the last 30 days. ` +
        (m.local_benchmark
          ? `Top-performing ${category} accounts in ${city} grew ${pct(m.local_benchmark)} in the same period. `
          : `The industry benchmark is ${pct(m.industry_benchmark)} monthly growth. `) +
        `Consistent posting cadence and Reels are the most reliable drivers of follower growth.`,
}

// Primary tie-break is each metric's original config weight (not the
// redistributed one); if that's also tied (reels_ratio and follower_growth
// both carry weight 0.10 in the current config), fall back to the fixed
// engagement_rate > posts_per_week > reels_ratio > follower_growth order.
function compareForTieBreak(a: MetricScore, b: MetricScore): number {
  if (a.weight !== b.weight) return b.weight - a.weight
  return TIE_BREAK_ORDER.indexOf(a.metric as MetricKey) - TIE_BREAK_ORDER.indexOf(b.metric as MetricKey)
}

// isGrowthRateSubstituted isn't part of MetricScore (it's a property of the
// business's own MetricValues, not any one metric), so it's threaded through
// as its own parameter rather than derived from `metrics` — per the
// instructions' note to "thread this through generateRecommendations as needed."
export function generateRecommendations(
  metrics: MetricScore[],
  config: CategoryConfig,
  category: string,
  city: string,
  isGrowthRateSubstituted: boolean,
  limit: number = 3
): RecommendationOutput[] {
  const eligible = metrics.filter(m => m.actual != null && m.gap > 0)

  const sorted = [...eligible].sort((a, b) => {
    if (Math.abs(a.priority - b.priority) < 0.001) {
      return compareForTieBreak(a, b)
    }
    return b.priority - a.priority
  })

  return sorted.slice(0, limit).map(m => ({
    metric: m.metric,
    priority_score: m.priority,
    recommendation_text: RECOMMENDATION_TEMPLATES[m.metric](m, category, city, isGrowthRateSubstituted),
    actual_value: m.actual,
    benchmark_value: m.effective_benchmark,
  }))
}
