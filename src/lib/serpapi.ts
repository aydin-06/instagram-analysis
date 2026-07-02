import { parseInstagramHandleFromUrl } from '@/lib/instagramHandle'

export class SerpApiError extends Error {}

interface SerpApiOrganicResult {
  position?: number
  title?: string
  link?: string
}

interface SerpApiSearchResponse {
  organic_results?: SerpApiOrganicResult[]
}

// Best-effort web-search fallback for when a business's own website doesn't
// link out to Instagram (or has no website on file at all). Throws on
// configuration/network/API failures — callers decide whether that's fatal
// or just means "leave the handle null for this one."
export async function findInstagramHandleViaSerpApi(
  query: string,
  options?: { location?: string; timeoutMs?: number }
): Promise<string | null> {
  const apiKey = process.env.SERP_API_KEY
  if (!apiKey) {
    throw new SerpApiError('SERP_API_KEY is not configured')
  }

  const params = new URLSearchParams({
    engine: 'google',
    q: query,
    api_key: apiKey,
  })
  if (options?.location) {
    params.set('location', options.location)
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 5000)

  let response: Response
  try {
    response = await fetch(`https://serpapi.com/search.json?${params.toString()}`, {
      signal: controller.signal,
    })
  } catch (err) {
    throw new SerpApiError(`Network error calling SerpAPI: ${(err as Error).message}`)
  } finally {
    clearTimeout(timeout)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new SerpApiError(`SerpAPI returned ${response.status}: ${body}`)
  }

  const data = (await response.json().catch(() => null)) as SerpApiSearchResponse | null
  const results = data?.organic_results ?? []

  for (const result of results) {
    const handle = parseInstagramHandleFromUrl(result.link)
    if (handle) return handle
  }

  return null
}
