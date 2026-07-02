import { NextResponse } from 'next/server'

interface PlaceDetailsRequestBody {
  place_id?: unknown
}

interface AddressComponent {
  longText?: string
  types?: string[]
}

interface PlaceDetailsApiResponse {
  displayName?: { text?: string }
  primaryType?: string
  formattedAddress?: string
  addressComponents?: AddressComponent[]
}

const TYPE_TO_CATEGORY: Record<string, string> = {
  restaurant: 'restaurant',
  food: 'restaurant',
  cafe: 'restaurant',
  bakery: 'restaurant',
  bar: 'restaurant',
  meal_takeaway: 'restaurant',
  meal_delivery: 'restaurant',
  pizza_restaurant: 'restaurant',
  italian_restaurant: 'restaurant',
  // TODO: expand this table as non-restaurant categories are added to benchmarks.ts
}

function mapCategory(primaryType: string | undefined): string {
  return TYPE_TO_CATEGORY[primaryType ?? ''] ?? 'restaurant'
}

function extractCity(components: AddressComponent[] | undefined): string {
  if (!components) return ''
  const locality = components.find(c => c.types?.includes('locality'))
  if (locality?.longText) return locality.longText
  const postalTown = components.find(c => c.types?.includes('postal_town'))
  return postalTown?.longText ?? ''
}

function errorResponse(status: number, message: string) {
  return NextResponse.json({ error: message }, { status })
}

export async function POST(request: Request) {
  let raw: unknown
  try {
    raw = await request.json()
  } catch {
    return errorResponse(400, 'Request body must be valid JSON')
  }

  if (typeof raw !== 'object' || raw === null) {
    return errorResponse(400, 'Request body must be a JSON object with "place_id"')
  }

  const { place_id: placeId } = raw as PlaceDetailsRequestBody
  if (typeof placeId !== 'string' || !placeId.trim()) {
    return errorResponse(400, 'Request body must include a non-empty "place_id" string')
  }

  const apiKey = process.env.GOOGLE_PLACES_API_KEY
  if (!apiKey) {
    return errorResponse(502, 'GOOGLE_PLACES_API_KEY is not configured')
  }

  let response: Response
  try {
    response = await fetch(`https://places.googleapis.com/v1/places/${placeId}`, {
      headers: {
        'X-Goog-Api-Key': apiKey,
        'X-Goog-FieldMask': 'displayName,primaryType,formattedAddress,addressComponents',
      },
    })
  } catch (err) {
    return errorResponse(502, `Network error calling Google Places API: ${(err as Error).message}`)
  }

  if (response.status === 404) {
    return errorResponse(404, `No place found for id "${placeId}"`)
  }

  if (!response.ok) {
    const body = await response.text().catch(() => '')
    return errorResponse(502, `Google Places API returned ${response.status}: ${body}`)
  }

  const data = (await response.json().catch(() => null)) as PlaceDetailsApiResponse | null
  if (!data || !data.displayName?.text) {
    return errorResponse(404, `No place found for id "${placeId}"`)
  }

  return NextResponse.json(
    {
      name: data.displayName.text,
      city: extractCity(data.addressComponents),
      category: mapCategory(data.primaryType),
      formatted_address: data.formattedAddress ?? '',
    },
    { status: 200 }
  )
}
