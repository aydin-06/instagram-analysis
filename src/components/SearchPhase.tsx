'use client'

import { useRef, useState } from 'react'
import { ArrowRight, BarChart2, CheckCircle, MapPin, Search } from 'lucide-react'

export interface SelectedPlace {
  place_id: string
  name: string
  address: string
}

interface Suggestion {
  place_id: string
  name: string
  address: string
}

interface SearchPhaseProps {
  selectedPlace: SelectedPlace | null
  onSelectPlace: (place: SelectedPlace | null) => void
  onRunReport: (place: SelectedPlace) => void
}

export default function SearchPhase({ selectedPlace, onSelectPlace, onRunReport }: SearchPhaseProps) {
  const [inputValue, setInputValue] = useState(selectedPlace?.name ?? '')
  const [suggestions, setSuggestions] = useState<Suggestion[]>([])
  // NodeJS.Timeout doesn't match setTimeout's return type in a browser/DOM-lib
  // context (this tsconfig has no "node" lib) — ReturnType<typeof setTimeout>
  // is the environment-agnostic way to type this.
  const debounceRef = useRef<ReturnType<typeof setTimeout>>(undefined)

  async function fetchSuggestions(value: string) {
    try {
      const res = await fetch('/api/autocomplete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ input: value }),
      })
      const data = await res.json()
      setSuggestions(data.suggestions ?? [])
    } catch {
      setSuggestions([])
    }
  }

  function handleInputChange(value: string) {
    setInputValue(value)
    onSelectPlace(null) // clear selection on new typing
    clearTimeout(debounceRef.current)
    if (value.length < 2) {
      setSuggestions([])
      return
    }
    debounceRef.current = setTimeout(() => fetchSuggestions(value), 300)
  }

  function handleSelectSuggestion(s: Suggestion) {
    onSelectPlace({ place_id: s.place_id, name: s.name, address: s.address })
    setSuggestions([])
    setInputValue(s.name)
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-stone-50">
      <div className="bg-white rounded-2xl shadow-md p-8 w-full max-w-md">
        <div className="mb-6">
          <div className="flex items-center gap-2">
            <BarChart2 className="w-4 h-4 text-blue-600" />
            <span className="text-xl font-semibold text-gray-900">Marketing Report</span>
          </div>
          <p className="text-sm text-gray-500 mt-1">
            See how your Instagram compares to local competitors
          </p>
        </div>

        <div className="relative">
          <div className="relative">
            <Search className="absolute left-3 top-3.5 text-gray-400 w-4 h-4" />
            <input
              type="text"
              value={inputValue}
              onChange={e => handleInputChange(e.target.value)}
              placeholder="Search your business name..."
              className="border border-gray-200 rounded-xl pl-10 pr-4 py-3 w-full focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {suggestions.length > 0 && !selectedPlace && (
            <div className="absolute top-full left-0 right-0 mt-1 bg-white rounded-xl shadow-lg border border-gray-100 z-10 overflow-hidden">
              {suggestions.map(s => (
                <div
                  key={s.place_id}
                  onClick={() => handleSelectSuggestion(s)}
                  className="flex items-start gap-3 px-4 py-3 hover:bg-gray-50 cursor-pointer transition-colors"
                >
                  <MapPin className="w-4 h-4 text-gray-400 mt-0.5 shrink-0" />
                  <div>
                    <div className="text-sm font-medium text-gray-900">{s.name}</div>
                    <div className="text-xs text-gray-500">{s.address}</div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {selectedPlace && (
            <div className="flex items-center gap-2 mt-2 text-sm text-gray-600">
              <CheckCircle className="w-4 h-4 text-green-500" />
              <span>&ldquo;{selectedPlace.name}&rdquo; selected</span>
            </div>
          )}
        </div>

        <button
          onClick={() => selectedPlace && onRunReport(selectedPlace)}
          disabled={!selectedPlace}
          className={`mt-6 w-full py-3 text-base bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-medium transition-colors flex items-center justify-center gap-2 ${
            !selectedPlace ? 'opacity-50 cursor-not-allowed' : ''
          }`}
        >
          Run a report
          <ArrowRight className="w-4 h-4" />
        </button>

        <p className="mt-4 text-center text-sm text-gray-400">
          or paste your{' '}
          <span className="underline cursor-pointer" onClick={() => alert('Coming soon')}>
            Instagram or website
          </span>
          {/* TODO: implement handle/URL direct entry as an alternative onboarding path */}
        </p>
      </div>
    </div>
  )
}
