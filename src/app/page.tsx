'use client'

import { useState } from 'react'
import { AlertCircle } from 'lucide-react'
import SearchPhase, { SelectedPlace } from '@/components/SearchPhase'
import LoadingPhase, { LoadingStep } from '@/components/LoadingPhase'
import ResultsPhase, { PipelineResult } from '@/components/ResultsPhase'

type Phase = 'search' | 'loading' | 'results' | 'error'

export default function Home() {
  const [phase, setPhase] = useState<Phase>('search')
  const [selectedPlace, setSelectedPlace] = useState<SelectedPlace | null>(null)
  const [currentStep, setCurrentStep] = useState<LoadingStep>('discover')
  const [completedSteps, setCompletedSteps] = useState<LoadingStep[]>([])
  const [result, setResult] = useState<PipelineResult | null>(null)
  const [errorMessage, setErrorMessage] = useState('')

  async function runPipeline(selected: SelectedPlace) {
    setPhase('loading')
    setCurrentStep('discover')
    setCompletedSteps([])

    try {
      // Step 1: Get full place details
      const detailsRes = await fetch('/api/place-details', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ place_id: selected.place_id }),
      })
      if (!detailsRes.ok) throw new Error('Could not load business details')
      const details = await detailsRes.json()

      // Step 2: Discover competitors
      const discoverRes = await fetch('/api/discover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: details.name,
          category: details.category,
          city: details.city,
        }),
      })
      if (!discoverRes.ok) throw new Error('Could not find this business or its competitors')
      const discoverData = await discoverRes.json()

      setCompletedSteps(['discover'])
      setCurrentStep('scrape')

      // Step 3: Scrape Instagram data
      const scrapeRes = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: discoverData.business.id }),
      })
      // Scrape returns 200 even on partial success — only hard-fail on 4xx/5xx
      if (!scrapeRes.ok) throw new Error('Instagram data could not be retrieved')

      setCompletedSteps(['discover', 'scrape'])
      setCurrentStep('analyze')

      // Step 4: Analyze and score
      const analyzeRes = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: discoverData.business.id }),
      })
      if (!analyzeRes.ok) throw new Error('Analysis failed — try again')
      const analyzeData = await analyzeRes.json()

      setCompletedSteps(['discover', 'scrape', 'analyze'])
      setResult({
        business_id: discoverData.business.id,
        business_name: details.name,
        formatted_address: details.formatted_address,
        instagram_score: analyzeData.instagram_score,
        metrics: analyzeData.metrics,
        recommendations: analyzeData.recommendations,
        data_quality: analyzeData.data_quality,
        // Use competitor_snapshots_used from analyze (not filtered_count from
        // discover): filtered_count = Places results that survived filtering;
        // competitor_snapshots_used = those that actually had Instagram
        // snapshot data. Only the latter contributed to the score.
        competitor_count: analyzeData.data_quality.competitor_snapshots_used,
      })
      setPhase('results')
    } catch (err) {
      setErrorMessage((err as Error).message)
      setPhase('error')
    }
  }

  // Preserves selectedPlace so the user doesn't have to re-search.
  function handleReturnToSearch() {
    setPhase('search')
  }

  // Full reset, including clearing the selected place.
  function handleSearchAgain() {
    setSelectedPlace(null)
    setPhase('search')
  }

  function handleStartOver() {
    setSelectedPlace(null)
    setResult(null)
    setPhase('search')
  }

  if (phase === 'loading') {
    return (
      <LoadingPhase
        businessName={selectedPlace?.name ?? ''}
        currentStep={currentStep}
        completedSteps={completedSteps}
        onCancel={handleReturnToSearch}
      />
    )
  }

  if (phase === 'results' && result) {
    return <ResultsPhase result={result} onStartOver={handleStartOver} />
  }

  if (phase === 'error') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-stone-50">
        <div className="bg-white rounded-2xl shadow-md p-8 w-full max-w-md">
          <AlertCircle className="w-8 h-8 text-red-400 mb-4 mx-auto" />
          <h2 className="text-lg font-semibold text-gray-900 mb-2 text-center">Something went wrong</h2>
          <p className="text-sm text-gray-500 text-center mb-6">{errorMessage}</p>
          <button
            onClick={handleReturnToSearch}
            className="w-full py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-medium transition-colors"
          >
            Try again
          </button>
          <p
            onClick={handleSearchAgain}
            className="mt-4 text-center text-sm text-blue-600 cursor-pointer hover:underline"
          >
            Search again
          </p>
        </div>
      </div>
    )
  }

  return (
    <SearchPhase
      selectedPlace={selectedPlace}
      onSelectPlace={setSelectedPlace}
      onRunReport={runPipeline}
    />
  )
}
