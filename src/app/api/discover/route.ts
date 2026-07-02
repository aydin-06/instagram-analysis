import { NextResponse } from 'next/server'
import { supabase } from '@/lib/supabase'
import { filterAndRankCompetitors } from '@/lib/competitors'
import { Business, Competitor, DiscoverResponse, PlacesResult } from '@/types'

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

// Best-effort discovery of an Instagram handle from the target's website.
// Not a hard requirement — any failure (no website, unreachable, no link found)
// just leaves instagram_handle null. SerpAPI fallback is out of scope here per
// the instructions doc; that's handled later by /api/scrape.
async function discoverInstagramHandle(websiteUri: string | undefined): Promise<string | null> {
  if (!websiteUri) return null

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 5000)

  try {
    const response = await fetch(websiteUri, { signal: controller.signal })
    if (!response.ok) return null

    const html = await response.text()
    const match = html.match(/https?:\/\/(?:www\.)?instagram\.com\/([a-zA-Z0-9._]+)/i)
    if (!match) return null

    const handle = match[1].replace(/\/$/, '')
    // Filter out generic Instagram paths that show up in nav/share widgets and
    // aren't actually account handles.
    const nonHandlePaths = new Set(['explore', 'accounts', 'p', 'reel', 'reels', 'stories', 'direct'])
    if (nonHandlePaths.has(handle.toLowerCase()) || handle.length === 0) return null

    return handle
  } catch {
    return null
  } finally {
    clearTimeout(timeout)
  }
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

  // 5. Best-effort Instagram handle discovery from the target's website
  const instagramHandle = await discoverInstagramHandle(targetPlace.websiteUri)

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
    const rows = rankedCompetitors.flatMap(c => {
      if (seenPlaceIds.has(c.id)) return []
      seenPlaceIds.add(c.id)
      return [{
        business_id: business.id,
        place_id: c.id,
        name: c.displayName.text,
        instagram_handle: null,
        price_level: normalizePriceLevel(c.priceLevel),
        cuisine_type: c.primaryType ?? null,
      }]
    })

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
