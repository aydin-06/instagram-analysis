// All Apify API calls go through this file. Downstream code (the /api/scrape
// route) only ever sees ScrapedProfile / ScrapedPost — never raw Apify output —
// so if an actor changes its field names, only this file needs updating.

const PROFILE_ACTOR_ID = 'apify/instagram-profile-scraper'
const POST_ACTOR_ID = 'apify/instagram-post-scraper'

export class ApifyError extends Error {
  isTimeout: boolean

  constructor(message: string, options?: { isTimeout?: boolean }) {
    super(message)
    this.name = 'ApifyError'
    this.isTimeout = options?.isTimeout ?? false
  }
}

// Raw types returned by Apify actors — field names depend on actor version.
// If the actor's actual output doesn't match these, update these types and
// leave a // TODO: comment noting what changed.
export interface ApifyProfileResult {
  username: string
  followersCount: number // verify field name against actor docs
  postsCount?: number
  biography?: string
}

export interface ApifyPostResult {
  timestamp: string // ISO 8601
  likesCount: number
  commentsCount: number
  type?: string // 'Image' | 'Video' | 'Sidecar' — verify against actor docs
  productType?: string // some actors use this for Reels detection ('clips')
  caption?: string // needed for own-account voice profile only
  hashtags?: string[] // some actors parse these out; if not, extract from caption
}

// Derived, normalised shape — this is what the route works with, not raw Apify output
export interface ScrapedProfile {
  handle: string
  follower_count: number | null
}

export interface ScrapedPost {
  timestamp: Date
  likes: number
  comments: number
  is_reel: boolean
  caption: string | null
  hashtags: string[]
}

// Apify actor IDs contain a slash (org/actor-name); the REST API expects it
// URL-encoded as a tilde.
function actorUrl(actorId: string): string {
  const encoded = actorId.replace('/', '~')
  return `https://api.apify.com/v2/acts/${encoded}/run-sync-get-dataset-items`
}

async function callApifyActor<T>(
  actorId: string,
  input: Record<string, unknown>,
  timeoutSeconds = 60
): Promise<T[]> {
  const apiKey = process.env.APIFY_API_KEY
  if (!apiKey) {
    throw new ApifyError('APIFY_API_KEY is not configured')
  }

  const url = `${actorUrl(actorId)}?token=${apiKey}&timeout=${timeoutSeconds}&memory=256`

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
  } catch (err) {
    throw new ApifyError(`Network error calling Apify actor "${actorId}": ${(err as Error).message}`)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    // Verified against a live timeout on the post-scraper actor: Apify's
    // run-sync-get-dataset-items endpoint does not reliably return HTTP 408
    // for a timed-out run — it returned 400 with a "TIMED-OUT" run status in
    // the error body instead. The instructions assumed a clean 408; checking
    // the body text as a fallback so the /api/scrape 504 mapping still works.
    const isTimeout = response.status === 408 || /timed[\s-]?out/i.test(body)
    if (isTimeout) {
      throw new ApifyError(`Apify actor "${actorId}" timed out after ${timeoutSeconds}s`, { isTimeout: true })
    }
    throw new ApifyError(`Apify actor "${actorId}" returned ${response.status}: ${body}`)
  }

  const data = (await response.json().catch(() => null)) as T[] | null
  if (!data) {
    throw new ApifyError(`Apify actor "${actorId}" returned an unparseable response`)
  }

  return data
}

function extractHashtagsFromCaption(caption: string | undefined): string[] {
  if (!caption) return []
  const matches = caption.match(/#([a-zA-Z0-9_]+)/g)
  return matches ?? []
}

// Reel detection: Apify actors vary on which field signals a Reel.
// 'clips' is Meta's internal productType name for Reels; some actor versions
// instead just set type: 'Video' for any video post (Reel or regular video post).
// TODO: verify this logic against the actual actor output once a real
// APIFY_API_KEY is available — if neither field is present on the real
// response, this currently defaults to false (treated as a standard post).
function isReel(post: ApifyPostResult): boolean {
  return post.productType === 'clips' || post.type === 'Video'
}

export async function fetchProfile(handle: string): Promise<ScrapedProfile> {
  const results = await callApifyActor<ApifyProfileResult>(PROFILE_ACTOR_ID, {
    usernames: [handle],
  })

  if (results.length === 0) {
    throw new ApifyError(`Apify profile scraper returned no results for handle "${handle}"`)
  }

  const profile = results[0]
  return {
    handle,
    follower_count: profile.followersCount ?? null,
  }
}

// The instructions spec a flat 60s timeout for all Apify calls. A live test
// against the post actor with resultsLimit=30 ran ~62s and was killed as
// TIMED-OUT — consistent with the instructions' own note that the post
// scraper is "slower" than the profile scraper. Giving it more headroom here
// rather than shrinking resultsLimit below the spec's "30 posts minimum."
// TODO: confirm with developer whether 120s is an acceptable ceiling, or if
// resultsLimit should be reduced instead to keep runs (and Apify cost) down.
const POST_ACTOR_TIMEOUT_SECONDS = 120

export async function fetchRecentPosts(handle: string, limit = 30): Promise<ScrapedPost[]> {
  // Verified against the live actor's input schema (GET .../builds/{buildId}):
  // required field is "username" (array of handles/URLs), not "directUrls" as
  // the instructions assumed. The instructions' assumed shape returned a real
  // 400 "Field input.username is required" on a live test call.
  // The actor also accepts multiple usernames in one array (true batching),
  // but fetchRecentPosts's signature is per-handle per the spec, so only a
  // single-element array is sent here.
  // TODO: if actor-call volume becomes a cost concern, restructure to accept
  // handle[] and batch multiple accounts into one "username" array per call.
  const results = await callApifyActor<ApifyPostResult>(
    POST_ACTOR_ID,
    { username: [handle], resultsLimit: limit },
    POST_ACTOR_TIMEOUT_SECONDS
  )

  if (results.length === 0) {
    throw new ApifyError(`Apify post scraper returned no results for handle "${handle}"`)
  }

  return results.map(post => ({
    timestamp: new Date(post.timestamp),
    likes: post.likesCount ?? 0,
    comments: post.commentsCount ?? 0,
    is_reel: isReel(post),
    caption: post.caption ?? null,
    hashtags: post.hashtags ?? extractHashtagsFromCaption(post.caption),
  }))
}

// Posts per week derived from timestamp spread across fetched posts
export function derivePostsPerWeek(posts: ScrapedPost[]): number | null {
  if (posts.length < 2) return null
  const sorted = [...posts].sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
  const newestMs = sorted[0].timestamp.getTime()
  const oldestMs = sorted[sorted.length - 1].timestamp.getTime()
  const daySpan = (newestMs - oldestMs) / (1000 * 60 * 60 * 24)
  if (daySpan < 1) return null
  return (posts.length / daySpan) * 7
}

// Ratio of Reels to total posts (0.0 – 1.0)
export function deriveReelsRatio(posts: ScrapedPost[]): number | null {
  if (posts.length === 0) return null
  const reelCount = posts.filter(p => p.is_reel).length
  return reelCount / posts.length
}

// Engagement rate: avg (likes + comments) across posts, divided by follower count
export function deriveEngagementRate(posts: ScrapedPost[], followerCount: number): number | null {
  if (posts.length === 0 || followerCount === 0) return null
  const totalEngagement = posts.reduce((sum, p) => sum + p.likes + p.comments, 0)
  const avgEngagement = totalEngagement / posts.length
  return avgEngagement / followerCount
}

// Average likes per post — used as follower growth rate substitute for new accounts
export function deriveAvgLikes(posts: ScrapedPost[]): number | null {
  if (posts.length === 0) return null
  return posts.reduce((sum, p) => sum + p.likes, 0) / posts.length
}

// Average comments per post
export function deriveAvgComments(posts: ScrapedPost[]): number | null {
  if (posts.length === 0) return null
  return posts.reduce((sum, p) => sum + p.comments, 0) / posts.length
}
