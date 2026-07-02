import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { filterAndRankCompetitors } from '@/lib/competitors'
import { parseInstagramHandleFromUrl } from '@/lib/instagramHandle'
import { findInstagramHandleViaSerpApi } from '@/lib/serpapi'
import { Business, Competitor, DiscoverResponse, PlacesResult } from '@/types'

// Caps simultaneous handle-discovery chains (website-scrape + SerpAPI
// fallback) for competitors — matches scrape/route.ts's CONCURRENCY_LIMIT for
// consistency across the codebase's two concurrency-capped call sites.
const COMPETITOR_HANDLE_DISCOVERY_CONCURRENCY_LIMIT = 5

const PLACES_FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.primaryType',
  'places.types',
  'places.priceLevel',
  'places.userRatingCount',
  'places.rating',
  'places.websiteUri',
  'places.servesBreakfast',
  'places.servesLunch',
  'places.servesDinner',
  'places.servesBrunch',
  'places.servesCocktails',
  'places.servesCoffee',
  'places.servesVegetarianFood',
].join(',')

const PRICE_LEVEL_MAPPING: Record<string, number> = {
  PRICE_LEVEL_FREE: 0,
  PRICE_LEVEL_INEXPENSIVE: 1,
  PRICE_LEVEL_MODERATE: 2,
  PRICE_LEVEL_EXPENSIVE: 3,
  PRICE_LEVEL_VERY_EXPENSIVE: 4,
}

function normalizePriceLevel(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (typeof value === 'string') return PRICE_LEVEL_MAPPING[value] ?? null
  return null
}

interface DiscoverRequestBody {
  name?: unknown
  category?: unknown
  city?: unknown
}

class PlacesApiError extends Error {}

function errorResponse(status: number, message: string) {
  return NextResponse.json({ error: message }, { status })
}

async function searchPlacesText(textQuery: string): Promise<PlacesResult[]> {
  const apiKey = process.env.GOOGLE_PLACES_API_KEY
  if (!apiKey) {
    throw new PlacesApiError('GOOGLE_PLACES_API_KEY is not configured')
  }

  let response: Response
  try {
    response = await fetch('https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': PLACES_FIELD_MASK,
      },
      body: JSON.stringify({ textQuery }),
    })
  } catch (err) {
    throw new PlacesApiError(`Network error calling Google Places API: ${(err as Error).message}`)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new PlacesApiError(`Google Places API returned ${response.status}: ${body}`)
  }

  const data = (await response.json().catch(() => null)) as { places?: PlacesResult[] } | null
  return data?.places ?? []
}

// Best-effort discovery of an Instagram handle from a business's website.
// Not a hard requirement — any failure (no website, unreachable, no link found)
// just leaves instagram_handle null.
async function discoverInstagramHandle(websiteUri: string | undefined): Promise<string | null> {
  if (!websiteUri) return null

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)

  try {
    const response = await fetch(websiteUri, { signal: controller.signal })
    if (!response.ok) return null

    const html = await response.text()
    return parseInstagramHandleFromUrl(html)
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
}

// Website-scrape first (free), SerpAPI web search as a fallback for accounts
// with no website on file or no discoverable Instagram link. Never throws —
// a single business/competitor's discovery failing must never fail the
// whole /api/discover request.
async function discoverHandleWithFallback(
  websiteUri: string | undefined,
  searchQuery: string,
  city: string
): Promise<string | null> {
  const viaWebsite = await discoverInstagramHandle(websiteUri)
  if (viaWebsite) return viaWebsite

  try {
    return await findInstagramHandleViaSerpApi(searchQuery, { location: city })
  } catch {
    return null
  }
}

// Runs async tasks with a concurrency cap, Promise.allSettled-style — a single
// task failing never aborts the others, and no more than `limit` handle-lookup
// chains are ever in flight at once.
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

// TODO: schema (Data Gathering Instructions.md) doesn't define a unique constraint
// on businesses(name, city), so a true DB-level upsert via .upsert({ onConflict })
// isn't safe to assume. Implementing upsert semantics at the application layer
// (select, then update-or-insert) instead. Flag for developer: add
// `unique(name, city)` to the businesses table if atomicity matters here.
async function upsertBusiness(input: {
  name: string
  category: string
  city: string
  instagram_handle: string | null
}): Promise<Business> {
  const { data: existing, error: selectError } = await supabase
    .from('businesses')
    .select('*')
    .eq('name', input.name)
    .eq('city', input.city)
    .maybeSingle()

  if (selectError) {
    throw new Error(selectError.message)
  }

  if (existing) {
    const { data, error } = await supabase
      .from('businesses')
      .update({
        category: input.category,
        instagram_handle: input.instagram_handle ?? existing.instagram_handle,
      })
      .eq('id', existing.id)
      .select()
      .single()

    if (error) throw new Error(error.message)
    return data as Business
  }

  const { data, error } = await supabase
    .from('businesses')
    .insert({
      name: input.name,
      category: input.category,
      city: input.city,
      instagram_handle: input.instagram_handle,
    })
    .select()
    .single()

  if (error) throw new Error(error.message)
  return data as Business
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
    return errorResponse(400, 'Request body must be a JSON object with "name", "category", and "city"')
  }

  const { name, category, city } = raw as DiscoverRequestBody

  if (
    typeof name !== 'string' || !name.trim() ||
    typeof category !== 'string' || !category.trim() ||
    typeof city !== 'string' || !city.trim()
  ) {
    return errorResponse(400, 'Request body must include non-empty "name", "category", and "city" strings')
  }

  // 2. Find the target business via Google Places Text Search
  let targetResults: PlacesResult[]
  try {
    targetResults = await searchPlacesText(`${name} ${city}`)
  } catch (err) {
    return errorResponse(502, `Failed to look up target business via Google Places: ${(err as Error).message}`)
  }

  if (targetResults.length === 0) {
    return errorResponse(404, `Could not find "${name}" in ${city} via Google Places`)
  }
  const targetPlace = targetResults[0]

  // 3. Find candidate competitors via Google Places Text Search
  let candidateResults: PlacesResult[]
  try {
    candidateResults = await searchPlacesText(`${category} in ${city}`)
  } catch (err) {
    return errorResponse(502, `Failed to look up competitors via Google Places: ${(err as Error).message}`)
  }
  const rawCount = candidateResults.length

  // Exclude the target business from its own competitor set
  const candidatesExcludingSelf = candidateResults.filter(c => c.id !== targetPlace.id)

  // 4. Filter and rank competitors
  const rankedCompetitors = filterAndRankCompetitors(targetPlace, candidatesExcludingSelf)

  // 5. Best-effort Instagram handle discovery for the target — skip entirely
  // if a handle is already on file. Google Places' fuzzy match for an
  // ambiguous/generic business name isn't guaranteed stable between calls
  // (confirmed live: the same name+city resolved to a different real place on
  // a later run), so re-discovering every time risks silently overwriting a
  // correct existing handle with a wrong one — upsertBusiness's coalesce only
  // guards against a *null* new value, not a *different* non-null one.
  // Mirrors the same skip-if-known protection applied to competitors below.
  const { data: existingBusinessForHandle } = await supabase
    .from('businesses')
    .select('instagram_handle')
    .eq('name', name)
    .eq('city', city)
    .maybeSingle()

  const instagramHandle = existingBusinessForHandle?.instagram_handle
    ?? (await discoverHandleWithFallback(targetPlace.websiteUri, `"${name}" ${city} Instagram`, city))

  // 6. Write business record (upsert by name + city)
  let business: Business
  try {
    business = await upsertBusiness({ name, category, city, instagram_handle: instagramHandle })
  } catch (err) {
    return errorResponse(500, `Failed to write business record: ${(err as Error).message}`)
  }

  // 7. Write competitor records, linked by business_id
  // This uses a DB-level unique constraint on (business_id, place_id) so repeated
  // discovery runs don't create duplicate competitor rows.
  let competitors: Competitor[] = []
  if (rankedCompetitors.length > 0) {
    const seenPlaceIds = new Set<string>()
    const uniqueCompetitors = rankedCompetitors.filter(c => {
      if (seenPlaceIds.has(c.id)) return false
      seenPlaceIds.add(c.id)
      return true
    })

    // 7a. Look up which of these competitors already have a stored handle —
    // a real read failure here is treated as fatal (500), not best-effort:
    // silently proceeding without this data risks nulling out a
    // previously-discovered handle when the upsert below runs.
    const { data: existingCompetitorRows, error: existingCompetitorsError } = await supabase
      .from('competitors')
      .select('place_id, instagram_handle')
      .eq('business_id', business.id)

    if (existingCompetitorsError) {
      return errorResponse(500, `Failed to look up existing competitors: ${existingCompetitorsError.message}`)
    }

    const existingHandleByPlaceId = new Map<string, string | null>(
      (existingCompetitorRows ?? []).map(r => [r.place_id, r.instagram_handle])
    )

    // 7b. Only attempt discovery for competitors that don't already have a
    // handle on file — skips the network entirely for already-solved ones,
    // saving cost and preventing a flaky re-run from regressing good data.
    const competitorsNeedingDiscovery = uniqueCompetitors.filter(c => !existingHandleByPlaceId.get(c.id))

    const discoveredHandles = await settleWithConcurrencyLimit(
      competitorsNeedingDiscovery.map(c => () =>
        discoverHandleWithFallback(c.websiteUri, `"${c.displayName.text}" ${city} Instagram`, city)
      ),
      COMPETITOR_HANDLE_DISCOVERY_CONCURRENCY_LIMIT
    )

    const newlyDiscoveredByPlaceId = new Map<string, string | null>()
    competitorsNeedingDiscovery.forEach((c, i) => {
      const result = discoveredHandles[i]
      newlyDiscoveredByPlaceId.set(c.id, result.status === 'fulfilled' ? result.value : null)
    })

    // 7c. Build rows — newly discovered > existing on file > null. Mirrors
    // the same coalesce idiom already used in upsertBusiness() above.
    const rows = uniqueCompetitors.map(c => ({
      business_id: business.id,
      place_id: c.id,
      name: c.displayName.text,
      instagram_handle: newlyDiscoveredByPlaceId.get(c.id) ?? existingHandleByPlaceId.get(c.id) ?? null,
      price_level: normalizePriceLevel(c.priceLevel),
      cuisine_type: c.primaryType ?? null,
    }))

    const { data, error } = await supabase
      .from('competitors')
      .upsert(rows, { onConflict: 'business_id,place_id' })
      .select()

    if (error) {
      return errorResponse(500, `Failed to write competitor records: ${error.message}`)
    }
    competitors = (data ?? []) as Competitor[]
  }

  // 8. Return DiscoverResponse
  const responseBody: DiscoverResponse = {
    business,
    competitors,
    filtered_count: competitors.length,
    raw_count: rawCount,
  }

  if (competitors.length < 5) {
    responseBody.warning = `Only ${competitors.length} competitor(s) survived filtering (target is 5-10). Competitor set is thin — consider relaxing adjacency rules.`
  }

  return NextResponse.json(responseBody, { status: 200 })
}
