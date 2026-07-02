import { NextResponse } from 'next/server'

interface AutocompleteRequestBody {
  input?: unknown
}

interface PlacePrediction {
  placeId: string
  structuredFormat?: {
    mainText?: { text?: string }
    secondaryText?: { text?: string }
  }
}

interface AutocompleteApiResponse {
  suggestions?: Array<{ placePrediction?: PlacePrediction }>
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
    return errorResponse(400, 'Request body must be a JSON object with "input"')
  }

  const { input } = raw as AutocompleteRequestBody
  if (typeof input !== 'string' || input.length < 2) {
    return errorResponse(400, 'Request body must include an "input" string of at least 2 characters')
  }

  const apiKey = process.env.GOOGLE_PLACES_API_KEY
  if (!apiKey) {
    console.error('GOOGLE_PLACES_API_KEY is not configured')
    return NextResponse.json({ suggestions: [] }, { status: 200 })
  }

  try {
    const response = await fetch('https://places.googleapis.com/v1/places:autocomplete', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': apiKey,
      },
      body: JSON.stringify({
        input,
        includedPrimaryTypes: ['establishment'],
      }),
    })

    if (!response.ok) {
      const body = await response.text().catch(() => '')
      console.error(`Google Places Autocomplete returned ${response.status}: ${body}`)
      return NextResponse.json({ suggestions: [] }, { status: 200 })
    }

    const data = (await response.json().catch(() => null)) as AutocompleteApiResponse | null
    const suggestions = (data?.suggestions ?? [])
      .map(s => s.placePrediction)
      .filter((p): p is PlacePrediction => !!p)
      .map(p => ({
        place_id: p.placeId,
        name: p.structuredFormat?.mainText?.text ?? '',
        address: p.structuredFormat?.secondaryText?.text ?? '',
      }))
      .slice(0, 5)

    return NextResponse.json({ suggestions }, { status: 200 })
  } catch (err) {
    console.error(`Network error calling Google Places Autocomplete: ${(err as Error).message}`)
    return NextResponse.json({ suggestions: [] }, { status: 200 })
  }
}
