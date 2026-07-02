import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import {
  ApifyError,
  ScrapedPost,
  ScrapedProfile,
  fetchProfile,
  fetchRecentPosts,
  derivePostsPerWeek,
  deriveReelsRatio,
  deriveEngagementRate,
  deriveAvgLikes,
  deriveAvgComments,
} from '@/lib/apify'
import { extractVoiceProfile } from '@/lib/voiceProfile'
import { AccountType, Business, Competitor } from '@/types'

const CONCURRENCY_LIMIT = 5

interface ScrapeRequestBody {
  business_id?: unknown
}

interface AccountToScrape {
  handle: string
  type: AccountType
}

interface AccountResult {
  account: AccountToScrape
  profile: PromiseSettledResult<ScrapedProfile>
  posts: PromiseSettledResult<ScrapedPost[]>
}

function errorResponse(status: number, message: string) {
  return NextResponse.json({ error: message }, { status })
}

function reasonMessage(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  return String(reason)
}

function isApifyTimeout(reason: unknown): boolean {
  return reason instanceof ApifyError && reason.isTimeout
}

// Runs async tasks with a concurrency cap, Promise.allSettled-style — a single
// task failing never aborts the others, and no more than `limit` Apify calls
// are ever in flight at once (per the instructions' "cap parallel runs at 5").
async function settleWithConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  limit: number
): Promise<PromiseSettledResult<T>[]> {
  const results: PromiseSettledResult<T>[] = new Array(tasks.length)
  let nextIndex = 0

  async function worker() {
    while (nextIndex < tasks.length) {
      const current = nextIndex++
      try {
        const value = await tasks[current]()
        results[current] = { status: 'fulfilled', value }
      } catch (reason) {
        results[current] = { status: 'rejected', reason }
      }
    }
  }

  const workerCount = Math.min(limit, tasks.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

export async function POST(request: Request) {
  // 1. Validate request body
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return errorResponse(400, 'Request body must be valid JSON')
  }

  if (typeof raw !== 'object' || raw === null) {
    return errorResponse(400, 'Request body must be a JSON object with "business_id"')
  }

  const { business_id: businessId } = raw as ScrapeRequestBody
  if (typeof businessId !== 'string' || !businessId.trim()) {
    return errorResponse(400, 'Request body must include a non-empty "business_id" string')
  }

  // 2. Look up the business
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

  // 3. Look up competitors linked to this business
  const { data: competitorRows, error: competitorsError } = await supabase
    .from('competitors')
    .select('*')
    .eq('business_id', businessId)

  if (competitorsError) {
    return errorResponse(500, `Failed to look up competitors: ${competitorsError.message}`)
  }
  const competitors = (competitorRows ?? []) as Competitor[]

  // 4. Build the account list, skipping anything without a discovered handle
  const accounts: AccountToScrape[] = []
  if (business.instagram_handle) {
    accounts.push({ handle: business.instagram_handle, type: 'own' })
  }
  for (const competitor of competitors) {
    if (competitor.instagram_handle) {
      accounts.push({ handle: competitor.instagram_handle, type: 'competitor' })
    }
  }
  const accountsSkipped = (business.instagram_handle ? 0 : 1) +
    competitors.filter(c => !c.instagram_handle).length

  // 5. Nothing to scrape
  if (accounts.length === 0) {
    return errorResponse(
      422,
      'No Instagram handles have been discovered yet for this business or its competitors. Re-run /api/discover or add handles manually before scraping.'
    )
  }

  // 6. Fetch profile + posts for every account, capped at 5 concurrent Apify
  // calls total (not 5 accounts — each account needs 2 calls).
  type Task = { account: AccountToScrape; kind: 'profile' | 'posts' }
  const tasks: Task[] = []
  for (const account of accounts) {
    tasks.push({ account, kind: 'profile' })
    tasks.push({ account, kind: 'posts' })
  }

  const settled = await settleWithConcurrencyLimit<ScrapedProfile | ScrapedPost[]>(
    tasks.map(task => () =>
      task.kind === 'profile'
        ? fetchProfile(task.account.handle)
        : fetchRecentPosts(task.account.handle, 30)
    ),
    CONCURRENCY_LIMIT
  )

  const resultsByHandle = new Map<string, AccountResult>()
  for (const account of accounts) {
    resultsByHandle.set(account.handle, {
      account,
      profile: { status: 'rejected', reason: new Error('not scheduled') },
      posts: { status: 'rejected', reason: new Error('not scheduled') },
    })
  }
  tasks.forEach((task, i) => {
    const entry = resultsByHandle.get(task.account.handle)
    if (!entry) return
    if (task.kind === 'profile') {
      entry.profile = settled[i] as PromiseSettledResult<ScrapedProfile>
    } else {
      entry.posts = settled[i] as PromiseSettledResult<ScrapedPost[]>
    }
  })

  // 7. Write a snapshot per account.
  // The profile and post scrapers are separate Apify actors specifically so a
  // slow/timed-out post scrape doesn't block writing what we do have — a
  // partial snapshot (follower count only, derived metrics null) is written
  // whenever the profile call succeeds, even if the post call failed.
  // TODO: the instructions' numbered step list says "for each account where
  // both calls succeeded," which reads stricter than the stated rationale for
  // splitting the two actor calls ("write a partial snapshot if post data
  // times out"). Implementing the partial-snapshot interpretation since it
  // matches that explicit rationale — confirm with developer if the stricter
  // all-or-nothing reading was actually intended.
  let accountsSucceeded = 0
  let accountsFailed = 0
  const failures: Array<{ handle: string; reason: string }> = []
  let sawApifyTimeout = false
  let ownCaptions: string[] | null = null

  for (const account of accounts) {
    const result = resultsByHandle.get(account.handle)
    if (!result) continue

    if (result.profile.status === 'rejected') {
      accountsFailed++
      failures.push({
        handle: account.handle,
        reason: `profile fetch failed: ${reasonMessage(result.profile.reason)}`,
      })
      if (isApifyTimeout(result.profile.reason)) sawApifyTimeout = true
      continue
    }

    const profile = result.profile.value
    let posts: ScrapedPost[] | null = null

    if (result.posts.status === 'fulfilled') {
      posts = result.posts.value
    } else {
      failures.push({
        handle: account.handle,
        reason: `posts fetch failed: ${reasonMessage(result.posts.reason)} (partial snapshot written with profile data only)`,
      })
      if (isApifyTimeout(result.posts.reason)) sawApifyTimeout = true
    }

    const snapshotRow = {
      account_handle: account.handle,
      account_type: account.type,
      snapshot_date: new Date().toISOString().split('T')[0],
      follower_count: profile.follower_count,
      posts_per_week: posts ? derivePostsPerWeek(posts) : null,
      reels_ratio: posts ? deriveReelsRatio(posts) : null,
      avg_likes: posts ? deriveAvgLikes(posts) : null,
      avg_comments: posts ? deriveAvgComments(posts) : null,
      engagement_rate: posts ? deriveEngagementRate(posts, profile.follower_count ?? 0) : null,
    }

    const { error: snapshotError } = await supabase
      .from('snapshots')
      .upsert(snapshotRow, { onConflict: 'account_handle,snapshot_date' })

    if (snapshotError) {
      accountsFailed++
      failures.push({ handle: account.handle, reason: `snapshot write failed: ${snapshotError.message}` })
      continue
    }

    accountsSucceeded++

    if (account.type === 'own' && posts) {
      const captions = posts.map(p => p.caption).filter((c): c is string => !!c)
      if (captions.length > 0) ownCaptions = captions
    }
  }

  // If every attempted account failed purely on Apify timeouts, surface that
  // distinctly rather than a generic 200 with zero snapshots written. A mix of
  // timeouts and successes still falls under "partial success" and stays 200.
  if (accountsSucceeded === 0 && sawApifyTimeout && failures.length === accounts.length) {
    return errorResponse(504, 'Apify actor(s) timed out for every account in this scrape — no snapshots were written.')
  }

  // 8. Voice profile — own account only, only if captions were available.
  // voice_profiles has no unique constraint on business_id in the current
  // schema (the CREATE TABLE in the instructions doesn't declare one), so
  // .upsert(..., { onConflict: 'business_id' }) fails with 42P10. Using the
  // same app-layer select-then-update-or-insert pattern already established
  // in discover/route.ts's upsertBusiness() instead.
  // TODO: flag to developer — add `unique(business_id)` to voice_profiles if
  // a real DB-level upsert is preferred here.
  let voiceProfileUpdated = false
  if (ownCaptions) {
    const profile = extractVoiceProfile(ownCaptions)

    const { data: existingProfile, error: selectError } = await supabase
      .from('voice_profiles')
      .select('id')
      .eq('business_id', businessId)
      .maybeSingle()

    if (!selectError) {
      const profileRow = {
        generated_at: new Date().toISOString(),
        avg_caption_length: profile.avg_caption_length,
        exclamation_density: profile.exclamation_density,
        emoji_density: profile.emoji_density,
        pov: profile.pov,
        recurring_themes: profile.recurring_themes,
        hashtag_patterns: profile.hashtag_patterns,
        emoji_usage: profile.emoji_usage,
        cta_patterns: profile.cta_patterns,
      }

      if (existingProfile) {
        const { error: updateError } = await supabase
          .from('voice_profiles')
          .update(profileRow)
          .eq('id', existingProfile.id)
        voiceProfileUpdated = !updateError
      } else {
        const { error: insertError } = await supabase
          .from('voice_profiles')
          .insert({ business_id: businessId, ...profileRow })
        voiceProfileUpdated = !insertError
      }
    }
  }

  const responseBody = {
    business_id: businessId,
    scraped_at: new Date().toISOString(),
    accounts_attempted: accounts.length,
    accounts_succeeded: accountsSucceeded,
    accounts_skipped: accountsSkipped,
    accounts_failed: accountsFailed,
    voice_profile_updated: voiceProfileUpdated,
    ...(failures.length > 0 ? { failures } : {}),
  }

  return NextResponse.json(responseBody, { status: 200 })
}
