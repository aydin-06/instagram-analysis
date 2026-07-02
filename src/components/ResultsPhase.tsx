import {
  ArrowRight,
  Calendar,
  CheckCircle,
  ChevronLeft,
  Heart,
  Info,
  TrendingUp,
  Video,
  type LucideIcon,
} from 'lucide-react'
import type { MetricScore, RecommendationOutput } from '@/lib/scoring'

export interface DataQuality {
  own_snapshot_date: string
  competitor_snapshots_used: number
  metrics_excluded: string[]
  growth_rate_substituted: boolean
  relative_scoring_available: boolean
}

export interface PipelineResult {
  business_id: string
  business_name: string
  formatted_address: string
  instagram_score: number
  metrics: MetricScore[]
  recommendations: RecommendationOutput[]
  data_quality: DataQuality
  competitor_count: number
}

interface ResultsPhaseProps {
  result: PipelineResult
  onStartOver: () => void
}

const METRIC_LABELS: Record<string, string> = {
  engagement_rate: 'Engagement rate',
  posts_per_week: 'Posts per week',
  reels_ratio: 'Reels share',
  follower_growth: 'Follower growth',
}

const METRIC_ICONS: Record<string, LucideIcon> = {
  engagement_rate: Heart,
  posts_per_week: Calendar,
  reels_ratio: Video,
  follower_growth: TrendingUp,
}

// growthSubstituted = result.data_quality.growth_rate_substituted — passed down
// so the function knows which format to apply for the follower_growth slot.
function formatMetricValue(metric: string, value: number, growthSubstituted: boolean): string {
  switch (metric) {
    case 'engagement_rate':
      return `${(value * 100).toFixed(1)}%`
    case 'posts_per_week':
      return `${value.toFixed(1)}x / week`
    case 'reels_ratio':
      return `${Math.round(value * 100)}% Reels`
    case 'follower_growth':
      // When growth_rate_substituted is true, actual value is avg_likes (a raw
      // count like 45.3), NOT a growth rate. Displaying as a percentage here
      // would produce nonsense like 4530.0%. Use the count format instead.
      if (growthSubstituted) {
        return `${value.toFixed(0)} avg likes`
      }
      return `${(value * 100).toFixed(1)}% growth`
    default:
      return value.toFixed(1)
  }
}

function priorityTier(priorityScore: number): { label: string; classes: string } {
  if (priorityScore > 0.15) return { label: 'High priority', classes: 'bg-red-50 text-red-600' }
  if (priorityScore > 0.08) return { label: 'Medium', classes: 'bg-amber-50 text-amber-600' }
  return { label: 'Low', classes: 'bg-gray-50 text-gray-500' }
}

export default function ResultsPhase({ result, onStartOver }: ResultsPhaseProps) {
  const { data_quality } = result
  const visibleMetrics = result.metrics.filter(m => m.actual != null).slice(0, 4)
  const visibleRecommendations = result.recommendations.slice(0, 3)

  return (
    <div className="min-h-screen bg-stone-50">
      <div className="max-w-3xl mx-auto px-6 py-10">
        <div
          onClick={onStartOver}
          className="flex items-center gap-1 text-sm text-blue-600 hover:underline cursor-pointer mb-6 w-fit"
        >
          <ChevronLeft className="w-4 h-4" />
          Start over
        </div>
        <h1 className="text-2xl font-semibold text-gray-900">{result.business_name}</h1>
        <p className="text-sm text-gray-500">{result.formatted_address}</p>

        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-8 mb-6 text-center mt-6">
          <div className="text-sm font-medium text-gray-500 uppercase tracking-wide mb-3">
            Instagram Score
          </div>
          <div>
            <span className="text-7xl font-bold text-gray-900">{result.instagram_score}</span>
            <span className="text-xl text-gray-400 ml-1">/100</span>
          </div>
          <div className="text-sm text-gray-500 mt-3">
            Benchmarked against {result.competitor_count} local businesses
          </div>
          {data_quality.metrics_excluded.length > 0 && (
            <div className="text-xs text-amber-600 mt-2 flex items-center justify-center gap-1">
              <TrendingUp className="w-3 h-3" />
              Score excludes {data_quality.metrics_excluded.map(m => METRIC_LABELS[m] ?? m).join(', ')} — data unavailable for this run
            </div>
          )}
        </div>

        <div className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-3 mt-6">
          Instagram Performance
        </div>
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 px-6">
          {visibleMetrics.map(m => (
            <div
              key={m.metric}
              className="flex items-center justify-between py-4 border-b border-gray-50 last:border-0"
            >
              <span className="text-sm text-gray-900">{METRIC_LABELS[m.metric] ?? m.metric}</span>
              {m.gap === 0 ? (
                <span className="flex items-center gap-2">
                  <span className="text-sm text-gray-400">
                    {formatMetricValue(m.metric, m.actual as number, data_quality.growth_rate_substituted)}
                  </span>
                  <span className="flex items-center text-sm font-medium text-green-600">
                    <CheckCircle className="w-3 h-3 text-green-500 mr-1" />
                    On target
                  </span>
                </span>
              ) : (
                <span className="flex items-center">
                  <span className="text-sm text-gray-400">
                    {formatMetricValue(m.metric, m.actual as number, data_quality.growth_rate_substituted)}
                  </span>
                  <ArrowRight className="w-3 h-3 text-gray-300 mx-2" />
                  <span className="text-sm font-bold text-blue-600">
                    {formatMetricValue(m.metric, m.effective_benchmark, data_quality.growth_rate_substituted)}
                  </span>
                </span>
              )}
            </div>
          ))}
        </div>

        <div className="text-sm font-semibold text-gray-500 uppercase tracking-wide mb-3 mt-6">
          Top Recommendations
        </div>
        {visibleRecommendations.map(r => {
          const Icon = METRIC_ICONS[r.metric] ?? Heart
          const tier = priorityTier(r.priority_score)
          return (
            <div key={r.metric} className="bg-white rounded-2xl shadow-sm border border-gray-100 p-5 mb-3">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <Icon className="w-4 h-4 text-blue-600" />
                  <span className="text-sm font-semibold text-gray-900">
                    {METRIC_LABELS[r.metric] ?? r.metric}
                  </span>
                </div>
                <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${tier.classes}`}>
                  {tier.label}
                </span>
              </div>
              <p className="text-sm text-gray-600 leading-relaxed">{r.recommendation_text}</p>
            </div>
          )
        })}

        {data_quality.growth_rate_substituted && (
          <div className="flex items-start gap-2 mt-8 p-4 bg-blue-50 rounded-xl">
            <Info className="w-4 h-4 text-blue-500 mt-0.5 shrink-0" />
            <p className="text-xs text-blue-700">
              Follower growth rate will be available after 30 days of tracking. Average likes per post is used as a proxy in the meantime.
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
